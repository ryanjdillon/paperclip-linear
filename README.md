# paperclip-linear

The owner's [Paperclip](https://paperclip.ing) plugins, the code they share,
and the Paperclip image that runs them. The docs start at
[docs/index.md](docs/index.md).

| Folder | What it is |
| --- | --- |
| [plugins/linear](plugins/linear/README.md) | Makes [Linear](https://linear.app) the source of truth for work that Paperclip's agents do. |
| [plugins/matrix](plugins/matrix/README.md) | Lets the owner chat with Paperclip's leads in Matrix, through Hermes. |
| [packages/shared](packages/shared/README.md) | Code that more than one plugin uses: webhook checks, plugin state, idempotency keys. |

## Development

Requires Node 24.11+ and pnpm (`nix develop` provides both, plus `just`).

```bash
pnpm install --frozen-lockfile
just check      # docs, typecheck, tests, dependency audit (CI runs this)
just build      # build every plugin into its dist/
```

## Image

Tagged releases (`v*`) publish `ghcr.io/ryanjdillon/paperclip-linear`: the
official Paperclip image with the Linear plugin baked in at
`/opt/paperclip-plugins/paperclip-linear`, the Matrix plugin at
`/opt/paperclip-plugins/paperclip-matrix`, and also the SSH sandbox provider
from `ryanjdillon/paperclip-image` (see
[setup](plugins/linear/docs/user/setup.md)). Pull requests that touch the
image only build it.

## Releases

The repo has one version, in `package.json` of the root, of each package and
plugin, and in each plugin's manifest (`plugins/*/src/manifest.ts`). To
release, set the new version in all of them in one commit, then tag it
`v<version>`.

## License

MIT
