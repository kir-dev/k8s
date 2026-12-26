{
  description = "Kir-Dev Kubernetes GitOps repository and development environment";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
      mkPkgs = system: nixpkgs.legacyPackages.${system};

      # Run app commands from the repository root even if invoked from a subdirectory.
      cdRepoRoot = ''
        repo_root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
        cd "$repo_root"
      '';

      # Every workload container must specify cpu, memory, and ephemeral-storage
      # requests and limits; omitting them breaks ArgoCD in nested vClusters.
      containerResourcesQuery = ''
        select(. != null and (.kind == "Deployment" or .kind == "StatefulSet" or .kind == "DaemonSet" or .kind == "Job"))
        | .metadata.name as $w
        | (.spec.template.spec.containers // [])[]
        | .name as $c
        | ["cpu", "memory", "ephemeral-storage"][] as $r
        | (select(.resources.requests[$r] == null) | "\($w)/\($c): missing requests.\($r)"),
          (select(.resources.limits[$r] == null)   | "\($w)/\($c): missing limits.\($r)")
      '';
    in
    {
      devShells = forAllSystems (
        system:
        let
          pkgs = mkPkgs system;
        in
        {
          default = pkgs.mkShellNoCC {
            packages = with pkgs; [
              # Kubernetes & GitOps CLI tools
              argocd
              k3d
              k9s
              kubeconform
              kubecolor
              kubectl
              kubectl-cnpg
              kubelogin-oidc
              kubernetes-helm
              vcluster

              # TypeScript / cdk8s runtime & tooling
              bun
              nodejs
              typescript

              # Data, YAML & repo utilities
              actionlint
              curl
              git
              jq
              yq-go

              # Nix formatting & linting
              deadnix
              nixfmt
              statix
            ];

            shellHook = ''
              export PS1="\[\e[1;34m\][dev-shell]\[\e[0m\] ''${PS1:-}"
            '';
          };
        }
      );

      packages = forAllSystems (
        system:
        let
          pkgs = mkPkgs system;
          mkApp =
            {
              name,
              description,
              runtimeInputs,
              text,
            }:
            pkgs.writeShellApplication {
              inherit name runtimeInputs;
              meta.description = description;
              text = ''
                ${cdRepoRoot}
                ${text}
              '';
            };
        in
        {
          import = mkApp {
            name = "k8s-import";
            description = "Install JS dependencies and generate cdk8s TypeScript imports";
            runtimeInputs = with pkgs; [
              bun
              git
              kubernetes-helm
              nodejs
            ];
            text = ''
              bun install --frozen-lockfile
              bun run cdk8s:import
            '';
          };

          synth = mkApp {
            name = "k8s-synth";
            description = "Synthesize one or all cdk8s apps into dist/";
            runtimeInputs = with pkgs; [
              bun
              git
              kubernetes-helm
              nodejs
            ];
            text = ''
              if [ ! -d node_modules ]; then
                bun install --frozen-lockfile
              fi
              if [ ! -d imports ]; then
                bun run cdk8s:import
              fi

              if [ "$#" -gt 0 ]; then
                for app in "$@"; do
                  bun .dev/cdk8s-synth.ts "$app"
                done
              else
                for app_file in */app.ts; do
                  bun .dev/cdk8s-synth.ts "''${app_file%/app.ts}"
                done
              fi
            '';
          };

          typecheck = mkApp {
            name = "k8s-typecheck";
            description = "Install deps/imports and run TypeScript typechecking (tsc --noEmit)";
            runtimeInputs = with pkgs; [
              bun
              git
              kubernetes-helm
              nodejs
              typescript
            ];
            text = ''
              bun install --frozen-lockfile
              bun run cdk8s:import
              tsc --noEmit
            '';
          };

          validate = mkApp {
            name = "k8s-validate";
            description = "Full validation: typecheck, cdk8s synth (prod+dev), resource limits, kubeconform, Kustomize/Helm";
            runtimeInputs = with pkgs; [
              bun
              coreutils
              findutils
              git
              jq
              kubeconform
              kubectl
              kubernetes-helm
              nodejs
              typescript
              yq-go
            ];
            text = ''
              fast=0
              if [ "''${1:-}" = "--fast" ]; then
                fast=1
              fi

              tmp="$(mktemp -d)"
              trap 'rm -rf "$tmp"' EXIT

              echo "==> Installing JS dependencies & cdk8s imports"
              bun install --frozen-lockfile
              bun run cdk8s:import

              echo "==> Typechecking TypeScript (tsc --noEmit)"
              tsc --noEmit

              echo "==> Synthesizing cdk8s apps (Production & Development)"
              for app_file in */app.ts; do
                app="''${app_file%/app.ts}"
                CDK8S_OUTDIR="$tmp/prod/$app" bun .dev/cdk8s-synth.ts "$app"
                ARGOCD_APP_SOURCE_REPO_URL="git://git-server.argocd.svc.cluster.local:9418/k8s.git" \
                  CDK8S_OUTDIR="$tmp/dev/$app" bun .dev/cdk8s-synth.ts "$app"
              done

              raw_yaml_files=(.dev/git-server.yaml .dev/dev-storage-classes.yaml)
              for d in */; do
                dir="''${d%/}"
                case "$dir" in
                  dist | imports | node_modules) continue ;;
                esac
                if [ ! -f "$dir/app.ts" ] && [ ! -f "$dir/kustomization.yaml" ]; then
                  for f in "$dir"/*.yaml; do
                    [ -f "$f" ] && raw_yaml_files+=("$f")
                  done
                fi
              done

              echo "==> Checking workload container resource requests/limits"
              missing_resources=0
              while IFS= read -r -d "" manifest; do
                bad="$(yq eval -o=json "$manifest" | jq -r '${containerResourcesQuery}')"
                if [ -n "$bad" ]; then
                  echo "ERROR in $manifest:" >&2
                  echo "$bad" >&2
                  missing_resources=1
                fi
              done < <(
                find "$tmp/prod" "$tmp/dev" -type f -name '*.yaml' -print0
                printf '%s\0' "''${raw_yaml_files[@]}"
              )
              if [ "$missing_resources" -ne 0 ]; then
                exit 1
              fi

              echo "==> Validating cdk8s & raw Kubernetes manifests with kubeconform"
              kubeconform -strict -ignore-missing-schemas -summary \
                "$tmp"/prod/*/*.k8s.yaml \
                "$tmp"/dev/*/*.k8s.yaml \
                "''${raw_yaml_files[@]}"

              if [ "$fast" -eq 0 ]; then
                echo "==> Building & validating Kustomize/Helm manifests"
                mkdir -p "$tmp/kustomize" "$tmp/rendered"
                for k in */kustomization.yaml; do
                  dir="''${k%/kustomization.yaml}"
                  cp -r "$dir" "$tmp/kustomize/$dir"
                  echo "  -> $dir"
                  kubectl kustomize --enable-helm "$tmp/kustomize/$dir" > "$tmp/rendered/$dir.yaml"
                done
                kubeconform -strict -ignore-missing-schemas -summary "$tmp"/rendered/*.yaml
              fi

              echo "All validations passed!"
            '';
          };

          local-up = mkApp {
            name = "k8s-local-up";
            description = "Create or reconnect the local k3d + nested vCluster + ArgoCD environment";
            runtimeInputs = with pkgs; [
              bun
              coreutils
              curl
              git
              k3d
              kubectl
              kubernetes-helm
              nodejs
              vcluster
            ];
            text = ''
              export ARGOCD_APP_SOURCE_REPO_URL="git://git-server.argocd.svc.cluster.local:9418/k8s.git"
              exec bun .dev/local-cluster.ts up "$@"
            '';
          };

          local-sync = mkApp {
            name = "k8s-local-sync";
            description = "Push committed HEAD to the local cluster git server and refresh ArgoCD";
            runtimeInputs = with pkgs; [
              bun
              coreutils
              git
              kubectl
            ];
            text = ''
              exec bun .dev/local-cluster.ts sync "$@"
            '';
          };

          local-down = mkApp {
            name = "k8s-local-down";
            description = "Delete the local k3d cluster";
            runtimeInputs = with pkgs; [
              bun
              git
              k3d
            ];
            text = ''
              exec bun .dev/local-cluster.ts down "$@"
            '';
          };

          bootstrap-prod = mkApp {
            name = "k8s-bootstrap-prod";
            description = "Bootstrap the production vc2 vCluster, ArgoCD, and ApplicationSet";
            runtimeInputs = with pkgs; [
              bun
              git
              kubectl
              kubernetes-helm
              nodejs
              vcluster
            ];
            text = ''
              exec bun .dev/bootstrap-prod.ts "$@"
            '';
          };

          renovate = mkApp {
            name = "k8s-renovate";
            description = "Run Renovate for a single app (pass APP_NAME)";
            runtimeInputs = with pkgs; [
              bun
              git
              nodejs
            ];
            text = ''
              exec bun .dev/renovate.ts "$@"
            '';
          };
        }
      );

      apps = forAllSystems (
        system:
        nixpkgs.lib.mapAttrs (_: pkg: {
          type = "app";
          program = nixpkgs.lib.getExe pkg;
          meta = {
            inherit (pkg.meta) description;
          };
        }) self.packages.${system}
      );

      checks = forAllSystems (
        system:
        let
          pkgs = mkPkgs system;
          mkCheck =
            name: deps: script:
            pkgs.runCommand name { nativeBuildInputs = deps; } ''
              set -euo pipefail
              cd ${self}
              ${script}
              touch "$out"
            '';
        in
        {
          nixfmt = mkCheck "check-nixfmt" [ pkgs.nixfmt ] ''
            nixfmt --check flake.nix
          '';

          statix = mkCheck "check-statix" [ pkgs.statix ] ''
            statix check .
          '';

          deadnix = mkCheck "check-deadnix" [ pkgs.deadnix ] ''
            deadnix --fail .
          '';

          actionlint = mkCheck "check-actionlint" [ pkgs.actionlint ] ''
            shopt -s nullglob
            workflows=(.github/workflows/*.yml .github/workflows/*.yaml)
            if [ "''${#workflows[@]}" -gt 0 ]; then
              actionlint "''${workflows[@]}"
            fi
          '';

          yaml-lint =
            mkCheck "check-yaml-lint"
              [
                pkgs.findutils
                pkgs.jq
                pkgs.yq-go
              ]
              ''
                while IFS= read -r -d "" f; do
                  yq eval -o=json "$f" > /dev/null
                done < <(find . -type f \( -name '*.yaml' -o -name '*.yml' \) -print0)

                for k in */kustomization.yaml; do
                  dir="$(dirname "$k")"
                  while IFS= read -r ref; do
                    [ -z "$ref" ] && continue
                    case "$ref" in
                      http://*|https://*) continue ;;
                    esac
                    if [ ! -e "$dir/$ref" ]; then
                      echo "ERROR: $k references missing file: $dir/$ref" >&2
                      exit 1
                    fi
                  done < <(yq eval -o=json "$k" | jq -r '(.resources // [])[], ((.helmCharts // [])[] | .valuesFile // empty)')

                  unpinned="$(yq eval -o=json "$k" | jq -r '(.helmCharts // [])[] | select(.version == null or .version == "") | .name')"
                  if [ -n "$unpinned" ]; then
                    echo "ERROR: $k has unpinned helmChart(s): $unpinned" >&2
                    exit 1
                  fi
                done

                raw_yaml_files=(.dev/git-server.yaml .dev/dev-storage-classes.yaml)
                for d in */; do
                  dir="''${d%/}"
                  if [ ! -f "$dir/app.ts" ] && [ ! -f "$dir/kustomization.yaml" ]; then
                    for f in "$dir"/*.yaml; do
                      [ -f "$f" ] && raw_yaml_files+=("$f")
                    done
                  fi
                done

                for f in "''${raw_yaml_files[@]}"; do
                  missing_meta="$(yq eval -o=json "$f" | jq -r '
                    select(. != null and (.apiVersion == null or .kind == null or .metadata.name == null))
                    | "missing apiVersion/kind/metadata.name"
                  ')"
                  if [ -n "$missing_meta" ]; then
                    echo "ERROR: $f has invalid Kubernetes resource document" >&2
                    exit 1
                  fi

                  bad_res="$(yq eval -o=json "$f" | jq -r '${containerResourcesQuery}')"
                  if [ -n "$bad_res" ]; then
                    echo "ERROR in $f:" >&2
                    echo "$bad_res" >&2
                    exit 1
                  fi
                done
              '';

          repo-structure =
            mkCheck "check-repo-structure"
              [
                pkgs.jq
                pkgs.gnugrep
              ]
              ''
                for json in package.json tsconfig.json flake.lock; do
                  jq empty "$json"
                done

                # Every top-level non-dot directory is picked up by ArgoCD's ApplicationSet (*).
                for d in */; do
                  dir="''${d%/}"
                  has_yaml=0
                  for f in "$dir"/*.yaml; do
                    if [ -f "$f" ]; then
                      has_yaml=1
                      break
                    fi
                  done
                  if [ ! -f "$dir/app.ts" ] && [ ! -f "$dir/kustomization.yaml" ] && [ "$has_yaml" -eq 0 ]; then
                    echo "ERROR: top-level directory '$dir/' has no app.ts, kustomization.yaml, or *.yaml (ArgoCD discovers all non-dot top-level dirs)" >&2
                    exit 1
                  fi
                done

                for app in */app.ts; do
                  if ! grep -Eq 'export[[:space:]]+default' "$app"; then
                    echo "ERROR: $app does not have a default export" >&2
                    exit 1
                  fi
                done

                for ren in */renovate.ts; do
                  dir="$(dirname "$ren")"
                  if [ ! -f "$dir/versions.ts" ]; then
                    echo "ERROR: $ren exists without sibling $dir/versions.ts" >&2
                    exit 1
                  fi
                done
              '';

          ts-syntax =
            mkCheck "check-ts-syntax"
              [
                pkgs.bun
                pkgs.findutils
              ]
              ''
                bun -e '
                  import { readFileSync } from "node:fs";
                  const transpiler = new Bun.Transpiler({ loader: "ts" });
                  const files = process.argv.slice(1);
                  for (const file of files) {
                    transpiler.transformSync(readFileSync(file, "utf8"));
                  }
                  console.log(`Parsed ''${files.length} TypeScript files cleanly`);
                ' -- $(find . -type f -name '*.ts' | sort)
              '';
        }
      );

      formatter = forAllSystems (
        system:
        let
          pkgs = mkPkgs system;
        in
        pkgs.writeShellApplication {
          name = "k8s-nixfmt";
          runtimeInputs = [ pkgs.nixfmt ];
          text = ''
            if [ "$#" -eq 0 ]; then
              exec nixfmt flake.nix
            else
              exec nixfmt "$@"
            fi
          '';
        }
      );
    };
}
