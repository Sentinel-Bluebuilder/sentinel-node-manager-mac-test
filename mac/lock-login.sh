#!/bin/bash
# lock-login.sh : nodes.forgetServer is for a server that refuses the login. This test user's own key is set aside,
# and the server puts it back by itself after 100 minutes.
set -euo pipefail
S() { ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -p 22022 -i "$SSH_KEYFILE" "$SSH_USER@$SSH_HOST" "$@" 2> /dev/null; }
S 'cd ~/.ssh && [ -s authorized_keys ] && { nohup setsid sh -c "sleep 6000; mv -f authorized_keys.off authorized_keys" > /dev/null 2>&1 < /dev/null & } && sleep 1 && mv authorized_keys authorized_keys.off && echo set-aside' | grep -q set-aside
if S true; then echo "FAIL  the server still accepts the login"; exit 1; fi
echo "PASS  the server refuses the login"
