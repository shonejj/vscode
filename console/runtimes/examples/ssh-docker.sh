#!/bin/sh
#
# Example provisioning script: runs each project box as a container on another machine over SSH.
# Add it on the "Where projects run" page as: /path/to/ssh-docker.sh
#
# The console calls it with one argument, start, stop or remove, and these variables:
#   PROJECT_ID, PROJECT_NAME   the project
#   BOX_TOKEN, BOX_AGENT       what the box needs (see console/runtime/box.ts)
#   BOX_BASE_PATH              the path the console serves the project under
#   the agent's keys           such as ANTHROPIC_API_KEY
# On start it must print one line of JSON as its last line: {"url": "http://host:port"}.
#
# The same contract fits any cloud: a VM from a template, a Firecracker microVM, a Fly Machine,
# a Kubernetes pod. The box needs a long-lived process and an inbound WebSocket, so function
# platforms such as AWS Lambda (15 minute limit, no inbound connections) are not a fit.
#
# Configure with:
#   BOX_SSH_HOST    user@host to run containers on (required)
#   BOX_IMAGE       image there (default agent-console-box)
#   BOX_PUBLIC_HOST the address the console reaches that machine at (default: the SSH host name)

set -eu
: "${BOX_SSH_HOST:?Set BOX_SSH_HOST to user@host}"
IMAGE="${BOX_IMAGE:-agent-console-box}"
NAME="agent-console-$PROJECT_ID"
PUBLIC_HOST="${BOX_PUBLIC_HOST:-${BOX_SSH_HOST#*@}}"

# Keys travel on the SSH connection's standard input, never on a command line.
remote_env() {
	env | grep -E '^(BOX_TOKEN|BOX_AGENT|[A-Z][A-Z0-9_]*_(API_KEY|TOKEN))=' || true
}

case "$1" in
	start)
		remote_env | ssh "$BOX_SSH_HOST" "cat > /tmp/$NAME.env && chmod 600 /tmp/$NAME.env \
			&& docker rm -f $NAME >/dev/null 2>&1; \
			docker run -d --name $NAME --env-file /tmp/$NAME.env -p 7700 \
				-v $NAME-workspace:/workspace -v $NAME-data:/data $IMAGE >/dev/null \
			&& rm -f /tmp/$NAME.env" >&2
		PORT=$(ssh "$BOX_SSH_HOST" "docker port $NAME 7700/tcp" | head -n1 | sed 's/.*://')
		echo "{\"url\": \"http://$PUBLIC_HOST:$PORT\"}"
		;;
	stop)
		ssh "$BOX_SSH_HOST" "docker rm -f $NAME" >/dev/null 2>&1 || true
		;;
	remove)
		ssh "$BOX_SSH_HOST" "docker rm -f $NAME; docker volume rm $NAME-workspace $NAME-data" >/dev/null 2>&1 || true
		;;
	*)
		echo "usage: $0 start|stop|remove" >&2
		exit 2
		;;
esac
