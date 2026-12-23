#!/bin/bash
# Double-click to stop Trade Easy and Trade Easy Flow.
cd "$(dirname "$0")" && ./trading.sh stop
echo
read -n 1 -s -r -p "Done. Press any key to close."
