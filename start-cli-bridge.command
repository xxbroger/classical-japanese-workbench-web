#!/bin/bash
cd "$(dirname "$0")"
exec python3 scripts/local_cli_bridge.py
