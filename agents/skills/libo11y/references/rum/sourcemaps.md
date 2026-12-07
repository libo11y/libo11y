# Source Maps (`@libo11y/sourcemaps`) and Gateway Symbolication

Upload JavaScript source maps at build time so `o11yrum-gateway` symbolicates minified browser and React Native error stacks and assigns stable `o11y.rum.error.fingerprint` values. The gateway never serves source maps back to clients.

## Install

```sh
npm install --save-dev @libo11y/sourcemaps
```

## CLI upload in CI

```sh
export O11Y_SOURCEMAPS_TOKEN="$UPLOAD_TOKEN"
libo11y-sourcemaps upload \
  --endpoint https://shop.example \
  --service shop-web \
  --release 1.4.2 \
  --url-prefix /assets/ \
  --delete \
  dist/assets
```

Flags:
- `--endpoint`: gateway base URL serving `/_o11y/v1/sourcemaps`
- `--service`: must match the client's `service.name`
- `--release`: must match the client's `service.version`
- `--url-prefix`: URL path where the directory is served (for example `/assets/`, or `~/` for site root)
- `--update-id`: mobile OTA update ID (`o11y.rum.app.update_id`) when applicable
- `--delete`: deletes uploaded `.map` files and strips `//# sourceMappingURL=` comments from built scripts

## Programmatic upload

<!-- generated:begin example:rum-sourcemaps -->
```ts
export async function publishSourceMaps(token: string) {
  return uploadSourceMaps({
    endpoint: "https://shop.example",
    token,
    service: "shop-web",
    version: "1.4.2",
    urlPrefix: "/assets/",
    directory: "dist/assets",
    deleteAfterUpload: true,
  });
}
```
<!-- generated:end example:rum-sourcemaps -->

## Gateway requirements

Configure `object_store` (`s3` or `filesystem`) and per-app `sourcemaps.upload_token_file` in `o11yrum-gateway`. Validate the config with `gateway_config_check`, and test local symbolication against a build directory or gateway store with the `symbolicate` MCP tool.

## Index maps (Metro bundles)

From `go/o11yrum` v0.9.0, `POST /_o11y/v1/sourcemaps` accepts Source Map v3 index maps (`sections`), such as Metro bundles, as well as flat maps. The gateway flattens an index map into a flat version 3 map before storing it, keeping the top-level `file` and `debugId`, so `v0.8.0` replicas read it during a rolling upgrade or a rollback.

- It answers 422 to a section with a `url` (remote sections are never fetched), a nested index map, or negative, non-monotonic, or overlapping section offsets.
- It answers 413 when the upload or the flattened map is larger than `sourcemaps.max_upload_bytes`.
- Gateways before v0.9.0 answer 422 to every index map.
