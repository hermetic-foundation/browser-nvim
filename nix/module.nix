{
  config,
  lib,
  pkgs,
  ...
}: let
  cfg = config.services.browser-nvim;
in {
  options.services.browser-nvim = {
    enable = lib.mkEnableOption "the browser-nvim per-user editor service";

    package = lib.mkOption {
      type = lib.types.package;
      defaultText = lib.literalExpression "inputs.browser-nvim.packages.${pkgs.system}.default";
      description = "browser-nvim package to install and run.";
    };

    neovim = lib.mkOption {
      type = lib.types.str;
      default = lib.getExe pkgs.neovim;
      description = "Absolute path to the Neovim executable spawned for each browser session.";
    };

    arguments = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [];
      description = "Arguments passed directly to each Neovim process without shell parsing.";
    };

    workingDirectory = lib.mkOption {
      type = lib.types.str;
      default = "%h";
      description = "Working directory of the user service and its Neovim sessions.";
    };

    openCommand = lib.mkOption {
      type = lib.types.str;
      default = lib.getExe' pkgs.xdg-utils "xdg-open";
      description = "Executable used by browser-nvim-launch to open a new editor URL.";
    };

    maxSessions = lib.mkOption {
      type = lib.types.ints.between 1 32;
      default = 4;
      description = "Maximum number of simultaneous browser Neovim sessions.";
    };
  };

  config = lib.mkIf cfg.enable {
    environment.systemPackages = [cfg.package];
    environment.sessionVariables.BROWSER_NVIM_OPEN_COMMAND = cfg.openCommand;

    systemd.user.services.browser-nvim = {
      description = "Browser Neovim service";
      documentation = ["https://github.com/hermetic-foundation/browser-nvim"];
      after = ["graphical-session-pre.target"];
      path = [config.system.path];
      environment = {
        BROWSER_NVIM_HOST = "127.0.0.1";
        BROWSER_NVIM_PORT = "0";
        BROWSER_NVIM_RUNTIME_DIR = "%t/browser-nvim";
        BROWSER_NVIM_NVIM = cfg.neovim;
        BROWSER_NVIM_ARGS_JSON = builtins.toJSON cfg.arguments;
        BROWSER_NVIM_MAX_SESSIONS = toString cfg.maxSessions;
      };
      serviceConfig = {
        Type = "simple";
        ExecStart = "${cfg.package}/bin/browser-nvim";
        WorkingDirectory = cfg.workingDirectory;
        Restart = "on-failure";
        RestartSec = "1s";
        UMask = "0077";
        KillMode = "process";
      };
    };
  };
}
