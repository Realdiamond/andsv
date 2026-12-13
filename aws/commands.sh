#!/usr/bin/env bash
# Andsv repo move: verify the AWS OIDC role works from Realdiamond/andsv.
# run: MOVE_TEST
set -euo pipefail
aws sts get-caller-identity --output json
