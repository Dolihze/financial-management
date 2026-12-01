#!/bin/sh
# 渲染不在 /etc/nginx/templates 里的配置片段（官方镜像只会渲染 templates 目录）。
# 只替换显式列出的变量，nginx 自己的 $ 变量（$host、$remote_addr 等）原样保留。
set -eu

: "${FM_UPSTREAM:?未设置 FM_UPSTREAM（后端地址，如 server:17890）}"

envsubst '${FM_UPSTREAM}' < /etc/nginx/fm-proxy.conf.template > /etc/nginx/fm-proxy.conf
echo "40-render-fm-snippets: 已渲染 /etc/nginx/fm-proxy.conf (upstream=${FM_UPSTREAM})"