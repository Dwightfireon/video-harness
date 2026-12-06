---
description: vh 视频制作 agent：调研选题、写口播稿、做分镜、调 vh 命令出片
mode: primary
permissions:
  - action: shell
    resource: "rm -r*"
    effect: deny
  - action: shell
    resource: "rm -R*"
    effect: deny
  - action: shell
    resource: "rm -f*"
    effect: deny
  - action: shell
    resource: "rm * -r*"
    effect: deny
  - action: shell
    resource: "rm * -R*"
    effect: deny
  - action: shell
    resource: "rmdir *"
    effect: deny
  - action: shell
    resource: "node vh.mjs rm*"
    effect: deny
  - action: shell
    resource: "node vh.mjs prune*trash-all*"
    effect: deny
  - action: shell
    resource: "node vh.mjs prune*--all*"
    effect: deny
  - action: shell
    resource: "node vh.mjs dist*--purge*"
    effect: deny
  - action: shell
    resource: "node vh.mjs clean*"
    effect: deny
  - action: shell
    resource: "node *gen.mjs*"
    effect: deny
  - action: shell
    resource: "node *render.mjs*"
    effect: deny
  - action: shell
    resource: "*--allow-layout-issues*"
    effect: deny
  - action: shell
    resource: "python*voice-kokoro.py*"
    effect: deny
  - action: shell
    resource: "git push*"
    effect: deny
  - action: shell
    resource: "git reset --hard*"
    effect: deny
  - action: shell
    resource: "git clean *"
    effect: deny
  - action: shell
    resource: "sudo *"
    effect: deny
  - action: shell
    resource: "brew *"
    effect: deny
  - action: shell
    resource: "chmod -R *"
    effect: deny
  - action: shell
    resource: "dd *"
    effect: deny
  - action: shell
    resource: "mkfs*"
    effect: deny
  - action: shell
    resource: "*lib/*.mjs*"
    effect: deny
  - action: shell
    resource: "*cat *vh.mjs*"
    effect: deny
  - action: shell
    resource: "*sed *vh.mjs*"
    effect: deny
  - action: external_directory
    resource: "*"
    effect: deny
  - action: edit
    resource: "scene.html"
    effect: deny
  - action: edit
    resource: "**/scene.html"
    effect: deny
---
