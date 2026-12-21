# Dockhand cloud gateway image

The ordinary Git deployment reads only `compose.dockhand.yaml`. It reuses the local `house-control-cloud-egress:git` image without building or pulling it. This lets app-only changes keep the existing gateway container, socket and private egress network in place. If the image is missing, do not replace it with an image from a registry.

On a fresh host, or during deliberate gateway-image maintenance, recreate the local build inputs from this repository and supply the existing stack environment privately. With the same Docker context and Compose project as the intended stack, build only the gateway from this checkout:

```sh
docker compose --project-name house-control-trial \
  -f compose.dockhand.yaml \
  -f compose.dockhand.cloud-bootstrap.yaml \
  build cloud-egress
```

Pass the stack's approved environment file using `--env-file` if you are not already exporting its values. Do not put household or account settings in Git. The `build` command does not stop or recreate a container. On a fresh host, run the ordinary deployment only after the local image exists. On a host with a running gateway, deliberately rebuilding its tag can cause the next ordinary deployment to replace the gateway; use this command only in an approved gateway maintenance window, not for app changes or TV rollback. Do not configure the webhook to include the bootstrap override.
