#!/bin/sh
# Installs or updates the lark-mcp executable from this repository's GitHub releases, then
# restarts the service if it is set up. Needs the GitHub CLI (gh), signed in with a token that
# can read this repository (see README, "Get the server").
#
#   sudo sh update.sh            # the newest release
#   sudo sh update.sh v1.2.0     # a given release
set -eu

REPO=hxueh/lark-mcp
DIR=/opt/lark-mcp

case "$(uname -m)" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) echo "No build for $(uname -m); install from source instead (see README)." >&2; exit 1 ;;
esac
NAME="lark-mcp-linux-$ARCH"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

gh release download ${1:+"$1"} --repo "$REPO" --pattern "$NAME" --pattern "$NAME.sha256" --dir "$TMP"
(cd "$TMP" && sha256sum --check --quiet "$NAME.sha256")

mkdir -p "$DIR"
install -m 0755 -o root -g root "$TMP/$NAME" "$DIR/lark-mcp.new"
mv -f "$DIR/lark-mcp.new" "$DIR/lark-mcp"
echo "Installed $NAME ${1:-(newest release)} in $DIR/lark-mcp"

# Settings moved from /opt/lark-mcp/.env to /etc/lark-mcp/lark-mcp.env after v1.0.0.
if [ -f "$DIR/.env" ] && [ ! -f /etc/lark-mcp/lark-mcp.env ]; then
  echo "Note: settings now live in /etc/lark-mcp/lark-mcp.env. Move them, and install the new service file:" >&2
  echo "  install -d -m 700 /etc/lark-mcp && mv $DIR/.env /etc/lark-mcp/lark-mcp.env && chmod 600 /etc/lark-mcp/lark-mcp.env" >&2
  echo "  gh release download --repo $REPO --pattern lark-mcp.service --dir $DIR --clobber && cp $DIR/lark-mcp.service /etc/systemd/system/ && systemctl daemon-reload" >&2
fi

if systemctl is-enabled --quiet lark-mcp 2>/dev/null; then
  systemctl restart lark-mcp
  echo "Restarted lark-mcp"
fi
