# DSH 消息撤回

DeepSeek Harness 桌面插件。点历史消息下方的铅笔，修改并发送后，**仍在原对话里继续**。例如原对话是 A → B → C，编辑 B 后会变成 A → B′：A 及其回复保留，旧 B、C 及回复退出聊天视图和后续模型请求。

## 安装

**不限制 DSH 客户端版本。** 插件在运行时检查原地撤回所需的会话接口。若接口缺失或行为改变，仍可能需要适配。安装包保留 Node.js ≥ 24.9.0 的运行环境要求。

从 [GitHub Releases](https://github.com/GxyFly/dsh-message-rewind/releases) 下载 `.tgz`，用 Desktop 自带 CLI 安装，再重启 DSH。Windows 示例，请按实际位置替换路径：

```powershell
& 'C:\path\to\dsh\resources\runtime\cli\bin\dsh.cmd' plugin --profile desktop add 'C:\path\to\dsh-message-rewind-0.2.0.tgz'
```

卸载：用同一 CLI 执行 `plugin --profile desktop remove dsh-message-rewind`。已回退的模型上下文不会因此改回去；卸载后原生界面可能再次显示本地日志里的旧轮次。

较早的 0.2.2 宿主请使用 GitHub Releases 中对应的旧插件版本。

## 使用

1. 点击要修改的用户消息下方的铅笔。编辑器会提示要保留的图片或文件数量。
2. 按 **Enter** 或点击「发送」。**Shift+Enter** 换行。输入法确认候选词时，Enter 不会发送。
3. 若仍在生成，按钮显示「停止并发送」。提交会请求停止当前生成，等待任务结束后再计算撤回范围。按 Esc 或点击「取消」退出编辑不会停止生成。

## 撤回范围

- 可编辑仍在模型上下文中的轮次首条用户消息。该轮后续追加内容也会退出上下文，不能单独编辑中途追加的消息。已被压缩替换的历史、子会话暂不支持。
- 允许跨越工具增减记录。插件使用 DSH 原生上下文替换，下一次请求由宿主按当前配置建立工具列表，不会恢复以前的工具或权限。
- 编辑时会复用原记录中的图片和文件。无法读取原附件时会停止提交。当前仅支持修改文字，需要输入非空文本。
- 生成标题、记录反馈等后台更新不会阻止提交。存在排队消息、新一轮对话或不能识别的并发修改时，请等对话稳定后重新打开编辑器。
- 撤回标记在模型调用前写入。后续模型调用失败不会自动撤销此次回退。旧内容仍保存在 DSH 本地日志中。工作区文件、长期记忆和外部操作不会回滚。

## 构建与验证

使用 Node.js 24.9 或更高版本。运行 `npm run build` 构建，`npm test` 测试，`npm pack` 打包。将 `DSH_SESSION_MODULE` 指向已安装的 `@deepseek-ai/dsh-session` ESM 入口，可额外运行 Session 引擎回放测试。

v0.2.0 在 Windows 0.3.0-rc.2 的独立 Web 配置验证了工具新增和移除后的原会话重发、聊天显示与重启结果。通过实际 Session 引擎检查模型上下文。该环境未配置模型凭据。

[MIT 许可证](LICENSE)。本项目是独立第三方插件。
