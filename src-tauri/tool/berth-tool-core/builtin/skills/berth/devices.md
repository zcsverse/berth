# 其他设备

默认都在本机做。只有用户点名另一台设备（或当前任务明确在那台上）才用下面的办法。

1. 找设备、它上面的终端和项目：`berth_list` 带 `find`（如 `macmini claude`），结果里有下一步怎么调用。全部设备用 `include: ["devices"]`，资源占用看 `berth mesh status`。
2. 读和写终端用 `berth_terminal_capture`、`berth_terminal_send`，`target` 直接写关键词（`macmini claude`）或 `macmini/项目:编号`，不必先找。
3. 跑一条命令：`berth mesh exec --device <设备> -- <命令>`（非交互，默认 30 秒超时，用 `--timeout` 调）。对方装了 Berth，它的 `berth` 命令也能这样跑。
4. 检查它的 Berth：`berth doctor --device <设备>`。

- 设备离线、没有控制权限、命令超时：把原因原样告诉用户。不要改到本机执行，也不要换一台试。
- 路径、已装的程序、系统都可能和本机不同，先在那台上确认，不照搬本机的。
- 删除、重启服务、改系统配置这类操作，先说清楚是哪台设备并得到用户同意。
