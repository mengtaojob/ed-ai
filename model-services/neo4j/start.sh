#!/usr/bin/env bash
set -euo pipefail
name=yd-ai-neo4j
if docker container inspect "$name" >/dev/null 2>&1; then
  docker start "$name"
else
  docker run -d --name "$name" -e NEO4J_AUTH=none \
    -p 127.0.0.1:7474:7474 -p 127.0.0.1:7687:7687 neo4j:5.26.0
fi
