# snxwboard for Tern

A [Tern](https://github.com/stencil-hq/tern) plugin that puts your coding agents beside your shell.
It reads the local `snxw` daemon (`GET /v1/sessions` on `127.0.0.1:7766`, or `SNXW_ADDR`) every
15 seconds, with the token from `snxw token`. Nothing leaves your machine.

- **Agents block**: sessions that need you first, then failed, running and recently idle ones,
  with repo, branch, agent and how long ago they last changed. Anything silent for a day is
  hidden as stale. `↑`/`↓` (or `k`/`j`) move, `Enter` opens the full board (`snxw open`),
  `r` refreshes.
- **Widget**: `2 need you · 1 failed` in Tern's widget bar (palette › Edit widgets…), or the
  running count when nothing needs you. Clicking it opens the block.
- **Open agents**: a palette command, bound to `alt+shift+cmd+a` (Super on Linux and Windows), that focuses the block or
  opens it beside the focused pane.

## Install

Install and start `snxw` on the machine that runs your panes, then:

```sh
tern plugin install github.com/SnxwFairies-Innovations-Private-Limited/snxwboard/integrations/tern
```

or, from a clone, loaded in place and reloaded on every save:

```sh
tern plugin link snxwboard/integrations/tern
```
