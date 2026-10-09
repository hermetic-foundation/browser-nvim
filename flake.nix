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
        preBuild = ''
          export GOMAXPROCS="$NIX_BUILD_CORES"
        '';

        installPhase = ''
          runHook preInstall
          mkdir -p "$out/bin" "$out/share/applications" "$out/share/browser-nvim/client" \
            "$out/share/browser-nvim/launcher" "$out/share/browser-nvim/server" "$out/share/systemd/user"
          cp -r dist/client/. "$out/share/browser-nvim/client/"
          cp dist/launcher/index.mjs "$out/share/browser-nvim/launcher/index.mjs"
          cp dist/launcher/cli.mjs "$out/share/browser-nvim/launcher/cli.mjs"
          cp dist/server/index.cjs "$out/share/browser-nvim/server/index.cjs"
          cp dist/server/worker.cjs "$out/share/browser-nvim/server/worker.cjs"
          makeWrapper ${pkgs.nodejs_24}/bin/node "$out/bin/browser-nvim" \
            --add-flags "$out/share/browser-nvim/launcher/cli.mjs" \
            --set BROWSER_NVIM_SERVER_ENTRY "$out/share/browser-nvim/server/index.cjs" \
            --set-default BROWSER_NVIM_SYSTEMCTL ${pkgs.systemd}/bin/systemctl \
            --set-default BROWSER_NVIM_OPEN_COMMAND ${pkgs.xdg-utils}/bin/xdg-open \
            --set BROWSER_NVIM_STATIC_DIR "$out/share/browser-nvim/client" \
            --set BROWSER_NVIM_WORKER "$out/bin/browser-nvim-worker" \
            --prefix PATH : ${pkgs.lib.makeBinPath [pkgs.neovim pkgs.wl-clipboard pkgs.xclip]}
          makeWrapper ${pkgs.nodejs_24}/bin/node "$out/bin/browser-nvim-worker" \
            --add-flags "$out/share/browser-nvim/server/worker.cjs" \
            --set BROWSER_NVIM_CLI "$out/bin/browser-nvim" \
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
            export GOMAXPROCS="$NIX_BUILD_CORES"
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
        unit = mkCheck "unit" ''npm run test -- --maxWorkers="$NIX_BUILD_CORES"'';
        e2e = pkgs.buildNpmPackage {
          pname = "browser-nvim-e2e";
          version = "0.1.0";
          src = source;
          npmDeps = package.npmDeps;
          dontNpmBuild = true;
          nativeBuildInputs = [pkgs.chromium pkgs.xorg-server pkgs.xclip];
          BROWSER_NVIM_E2E_SERVER_COMMAND = pkgs.lib.getExe package;
          PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = pkgs.lib.getExe pkgs.chromium;
          FONTCONFIG_FILE = pkgs.makeFontsConf {
            fontDirectories = [pkgs.dejavu_fonts];
          };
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
        nixos-module = let
          restartClient = pkgs.writeText "browser-nvim-restart-client.mjs" ''
            import { readFileSync, writeFileSync } from "node:fs";

            const [endpointPath, markerPath, requestedSession] = process.argv.slice(2);
            const endpoint = JSON.parse(readFileSync(endpointPath, "utf8"));
            const query = requestedSession ? `?session=''${requestedSession}` : "";
            const socket = new WebSocket(
              `ws://''${endpoint.host}:''${endpoint.port}/api/nvim''${query}`,
              ["browser-nvim", `browser-nvim.auth.''${endpoint.token}`],
            );
            const timeout = setTimeout(() => process.exit(2), 15000);
            socket.addEventListener("open", () => {
              socket.send(JSON.stringify({ type: "attach", columns: 80, rows: 24 }));
            });
            socket.addEventListener("message", (event) => {
              const message = JSON.parse(String(event.data));
              if (message.type !== "ready") return;
              clearTimeout(timeout);
              if (!requestedSession) {
                socket.send(JSON.stringify({ type: "input", keys: "iVM_RESTART_STATE<Esc>" }));
              }
              writeFileSync(markerPath, JSON.stringify({ sessionId: message.sessionId }));
            });
            socket.addEventListener("close", (event) => {
              clearTimeout(timeout);
              process.exit(event.code === 1012 ? 0 : 3);
            });
          '';
        in
          pkgs.testers.runNixOSTest {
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
              systemd.user.services.browser-nvim.environment.BROWSER_NVIM_ENABLE_TEST_API = "1";
              users.users.editor = {
                isNormalUser = true;
                uid = 1000;
                linger = true;
              };
              environment.systemPackages = [pkgs.curl pkgs.jq pkgs.nodejs_24];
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
              machine.succeed("runuser -u editor -- sh -c '${pkgs.nodejs_24}/bin/node ${restartClient} /run/user/1000/browser-nvim/endpoint.json /tmp/first-session.json >/tmp/browser-client.log 2>&1 & echo $! >/tmp/browser-client.pid'")
              machine.wait_until_succeeds("test -s /tmp/first-session.json")
              machine.wait_until_succeeds("endpoint=/run/user/1000/browser-nvim/endpoint.json; port=$(jq -r .port $endpoint); curl -s http://127.0.0.1:$port/api/test/sessions | jq -e '[.[].bufferLines[]?] | any(contains(\"VM_RESTART_STATE\"))'")
              machine.succeed("cp /run/user/1000/browser-nvim/endpoint.json /tmp/first-endpoint.json; session=$(jq -r .sessionId /tmp/first-session.json); jq -r .pid /run/user/1000/browser-nvim/sessions/$session/worker.json >/tmp/first-worker-pid")
              machine.succeed("systemctl --machine=editor@ --user restart browser-nvim.service")
              machine.wait_until_succeeds("test -s /run/user/1000/browser-nvim/endpoint.json && test $(jq -r .pid /run/user/1000/browser-nvim/endpoint.json) != $(jq -r .pid /tmp/first-endpoint.json)")
              machine.succeed("test $(jq -r .port /run/user/1000/browser-nvim/endpoint.json) = $(jq -r .port /tmp/first-endpoint.json); test $(jq -r .token /run/user/1000/browser-nvim/endpoint.json) = $(jq -r .token /tmp/first-endpoint.json); session=$(jq -r .sessionId /tmp/first-session.json); test $(cat /tmp/first-worker-pid) = $(jq -r .pid /run/user/1000/browser-nvim/sessions/$session/worker.json)")
              machine.succeed("session=$(jq -r .sessionId /tmp/first-session.json); runuser -u editor -- sh -c '${pkgs.nodejs_24}/bin/node ${restartClient} /run/user/1000/browser-nvim/endpoint.json /tmp/second-session.json '$session' >/tmp/browser-reconnect.log 2>&1 & echo $! >/tmp/browser-reconnect.pid'")
              machine.wait_until_succeeds("test -s /tmp/second-session.json")
              machine.wait_until_succeeds("endpoint=/run/user/1000/browser-nvim/endpoint.json; port=$(jq -r .port $endpoint); curl -s http://127.0.0.1:$port/api/test/sessions | jq -e '[.[].bufferLines[]?] | any(contains(\"VM_RESTART_STATE\"))'")
              machine.succeed("kill $(cat /tmp/browser-reconnect.pid)")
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
          pkgs.xorg-server
          pkgs.xclip
        ];
        PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = pkgs.lib.getExe pkgs.chromium;
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1";
      };
    });

    formatter = forAllSystems (system: nixpkgs.legacyPackages.${system}.alejandra);
  };
}
