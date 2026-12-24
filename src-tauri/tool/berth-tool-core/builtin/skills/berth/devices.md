# 其他设备

默认都在本机做。只有用户点名另一台设备（或当前任务明确在那台上）才用下面的办法。

1. 看有哪些设备、谁在线：`berth mesh status`（或 `berth_list` 带 `include: ["devices"]`）。名字按这里的写。
2. 看它的终端：`berth terminal --device <设备> ls`；读和写用 `berth_terminal_capture`、`berth_terminal_send` 的 `device` 参数。
3. 跑一条命令：`berth mesh exec --device <设备> -- <命令>`（非交互，默认 30 秒超时，用 `--timeout` 调）。对方装了 Berth，它的 `berth` 命令也能这样跑。
4. 检查它的 Berth：`berth doctor --device <设备>`。

- 设备离线、没有控制权限、命令超时：把原因原样告诉用户。不要改到本机执行，也不要换一台试。
- 路径、已装的程序、系统都可能和本机不同，先在那台上确认，不照搬本机的。
- 删除、重启服务、改系统配置这类操作，先说清楚是哪台设备并得到用户同意。
