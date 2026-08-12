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
    nixosModules.default = {
      lib,
      pkgs,
      ...
    }: {
      imports = [./nix/module.nix];
      services.browser-nvim.package = lib.mkDefault self.packages.${pkgs.stdenv.hostPlatform.system}.default;
    };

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

        nativeBuildInputs = [pkgs.desktop-file-utils pkgs.makeWrapper];

        npmBuildScript = "build";

        installPhase = ''
          runHook preInstall
          mkdir -p "$out/bin" "$out/share/applications" "$out/share/browser-nvim/client" \
            "$out/share/browser-nvim/launcher" "$out/share/browser-nvim/server" "$out/share/systemd/user"
          cp -r dist/client/. "$out/share/browser-nvim/client/"
          cp dist/launcher/index.mjs "$out/share/browser-nvim/launcher/index.mjs"
          cp dist/server/index.cjs "$out/share/browser-nvim/server/index.cjs"
          makeWrapper ${pkgs.nodejs_24}/bin/node "$out/bin/browser-nvim" \
            --add-flags "$out/share/browser-nvim/server/index.cjs" \
            --set BROWSER_NVIM_STATIC_DIR "$out/share/browser-nvim/client" \
            --prefix PATH : ${pkgs.lib.makeBinPath [pkgs.neovim]}
          makeWrapper ${pkgs.nodejs_24}/bin/node "$out/bin/browser-nvim-launch" \
            --add-flags "$out/share/browser-nvim/launcher/index.mjs" \
            --set-default BROWSER_NVIM_SYSTEMCTL ${pkgs.systemd}/bin/systemctl \
            --set-default BROWSER_NVIM_OPEN_COMMAND ${pkgs.xdg-utils}/bin/xdg-open \
            --set-default BROWSER_NVIM_NOTIFY_COMMAND ${pkgs.libnotify}/bin/notify-send
          install -Dm444 nix/browser-nvim.desktop "$out/share/applications/browser-nvim.desktop"
          substitute nix/browser-nvim.service.in "$out/share/systemd/user/browser-nvim.service" \
            --replace-fail @browser_nvim@ "$out"
          desktop-file-validate "$out/share/applications/browser-nvim.desktop"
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
      launch = {
        type = "app";
        program = "${self.packages.${system}.default}/bin/browser-nvim-launch";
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
    in
      {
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
      }
      // nixpkgs.lib.optionalAttrs (system == "x86_64-linux") {
        nixos-module = pkgs.testers.runNixOSTest {
          name = "browser-nvim-user-service";
          nodes.machine = {pkgs, ...}: {
            imports = [self.nixosModules.default];
            services.browser-nvim = {
              enable = true;
              package = self.packages.${system}.default;
              neovim = pkgs.lib.getExe pkgs.neovim;
              arguments = ["--clean" "-n" "-i" "NONE"];
              maxSessions = 2;
            };
            users.users.editor = {
              isNormalUser = true;
              uid = 1000;
              linger = true;
            };
            environment.systemPackages = [pkgs.curl pkgs.jq];
          };
          testScript = ''
            start_all()
            machine.wait_for_unit("multi-user.target")
            machine.wait_for_unit("user@1000.service")
            machine.succeed("systemctl --machine=editor@ --user start browser-nvim.service")
            machine.wait_until_succeeds("test -s /run/user/1000/browser-nvim/endpoint.json")
            machine.succeed("test $(stat -c %a /run/user/1000/browser-nvim) = 700")
            machine.succeed("test $(stat -c %a /run/user/1000/browser-nvim/endpoint.json) = 600")
            machine.succeed("test $(jq -r .host /run/user/1000/browser-nvim/endpoint.json) = 127.0.0.1")
            machine.succeed("endpoint=/run/user/1000/browser-nvim/endpoint.json; port=$(jq -r .port $endpoint); token=$(jq -r .token $endpoint); nonce=$(jq -r .nonce $endpoint); test $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$port/api/health) = 403; test $(curl -s -H \"Authorization: Bearer $token\" -H \"X-Browser-Nvim-Nonce: $nonce\" http://127.0.0.1:$port/api/health | jq -r .status) = ok")
            machine.succeed("systemctl --machine=editor@ --user stop browser-nvim.service")
            machine.wait_until_succeeds("test ! -e /run/user/1000/browser-nvim/endpoint.json")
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
