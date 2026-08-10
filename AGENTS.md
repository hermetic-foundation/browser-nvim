# Repository workflow

- Integrate every implementation and test dependency through `flake.nix` and
  keep `flake.lock` committed.
- Use Jujutsu (`jj`) for version-control mutations.
- Split changes into atomic commits with Conventional Commit messages.
- End completed work on the `main` bookmark and push `main` to `origin`.
- Add end-to-end coverage for every behavioral change. Run
  `nix flake check -L` before pushing; this must include the real-Neovim browser
  E2E check against the installed Nix package.
