{
  description = "A browser-native UI for Neovim's external UI API";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = {
    self,
    nixpkgs,
    ...
  }: let
    supportedSystems = ["x86_64-linux" "aarch64-linux"];
    forAllSystems = nixpkgs.lib.genAttrs supportedSystems;
  in {
    packages = forAllSystems (system: let
      pkgs = nixpkgs.legacyPackages.${system};
      source = pkgs.lib.cleanSourceWith {
        src = ./.;
        filter = path: type: let
          name = baseNameOf path;
        in
          !(
            (type == "directory" && builtins.elem name [".git" ".jj" "dist" "node_modules" "playwright-report" "test-results"])
            || (type == "symlink" && name == "result")
          );
      };
    in {
      default = pkgs.buildNpmPackage {
        pname = "browser-nvim";
        version = "0.1.0";
        src = source;
        npmDepsHash = "sha256-LEIBQV94WC5OPHTAUoqyeaC32AfDRWzW4Pta0D31zYQ=";

        nativeBuildInputs = [pkgs.makeWrapper];

        npmBuildScript = "build";

        installPhase = ''
          runHook preInstall
          mkdir -p "$out/bin" "$out/share/browser-nvim/client" "$out/share/browser-nvim/server"
          cp -r dist/client/. "$out/share/browser-nvim/client/"
          cp dist/server/index.cjs "$out/share/browser-nvim/server/index.cjs"
          makeWrapper ${pkgs.nodejs_24}/bin/node "$out/bin/browser-nvim" \
            --add-flags "$out/share/browser-nvim/server/index.cjs" \
            --set BROWSER_NVIM_STATIC_DIR "$out/share/browser-nvim/client" \
            --prefix PATH : ${pkgs.lib.makeBinPath [pkgs.neovim]}
          runHook postInstall
        '';

        meta = {
          description = "Browser-native frontend for Neovim's external UI API";
          homepage = "https://github.com/hermetic-foundation/browser-nvim";
          license = pkgs.lib.licenses.mit;
          mainProgram = "browser-nvim";
          platforms = pkgs.lib.platforms.linux;
        };
      };
    });

    apps = forAllSystems (system: {
      default = {
        type = "app";
        program = "${self.packages.${system}.default}/bin/browser-nvim";
      };
    });

    checks = forAllSystems (system: let
      pkgs = nixpkgs.legacyPackages.${system};
      package = self.packages.${system}.default;
      source = package.src;
      mkCheck = name: command:
        pkgs.buildNpmPackage {
          pname = "browser-nvim-${name}";
          version = "0.1.0";
          src = source;
          npmDeps = package.npmDeps;
          dontNpmBuild = true;
          installPhase = ''
            runHook preInstall
            ${command}
            touch "$out"
            runHook postInstall
          '';
        };
    in {
      build = package;
      typecheck = mkCheck "typecheck" "npm run typecheck";
      lint = mkCheck "lint" "npm run lint";
      unit = mkCheck "unit" "npm run test";
      e2e = pkgs.buildNpmPackage {
        pname = "browser-nvim-e2e";
        version = "0.1.0";
        src = source;
        npmDeps = package.npmDeps;
        dontNpmBuild = true;
        nativeBuildInputs = [pkgs.chromium];
        BROWSER_NVIM_E2E_SERVER_COMMAND = pkgs.lib.getExe package;
        PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = pkgs.lib.getExe pkgs.chromium;
        installPhase = ''
          runHook preInstall
          export HOME="$TMPDIR/home"
          mkdir -p "$HOME"
          ./node_modules/.bin/playwright test
          touch "$out"
          runHook postInstall
        '';
      };
    });

    devShells = forAllSystems (system: let
      pkgs = nixpkgs.legacyPackages.${system};
    in {
      default = pkgs.mkShell {
        packages = [
          pkgs.chromium
          pkgs.jujutsu
          pkgs.neovim
          pkgs.nodejs_24
        ];
        PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = pkgs.lib.getExe pkgs.chromium;
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1";
      };
    });

    formatter = forAllSystems (system: nixpkgs.legacyPackages.${system}.alejandra);
  };
}
