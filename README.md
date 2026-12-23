# 内容工作台（Content Workbench）

在本机内容目录里管理一集内容：列目录、按日期建文件夹、存脚本规则、等成片落盘、出字幕与烧录、生成并审查封面、整理目录、记录发布标记。

## 约定

- 内容目录默认 `~/Movies/视频项目`（非 macOS 为 `~/Videos/视频项目`），可在设置里换。
- 一集一个子文件夹，命名 `YYYY-MM-DD_可读标题`。
- 选题 `topic.md`，脚本 `script.md`，成片是这个文件夹里的 MP4 / MOV；带字幕成片命名 `*_subtitled.mp4`。
- 封面直接放在这一集文件夹里，文件名以 `_3x4.png`、`_4x3.png`、`_16x9.png` 结尾（与 oil-cover 的输出一致）；公众号成稿放在 `公众号文章/`。
- 插件状态（`settings.json`、`overlay.json`）默认在 `~/.agh-oil-creator`，可用环境变量 `AGH_OIL_CREATOR_HOME` 改位置。磁盘文件始终是正文真源。

## 工具

| 工具 | 作用 |
| --- | --- |
| `oil_creator_guide` | 自举指引：完整工作流 + 当前能力状态 |
| `oil_list_content` | 列出每一集和阶段 |
| `oil_script_rules` | 读或写脚本规则（人设） |
| `oil_creator_setup` | 只读检查环境，或预览后保存目录与启用平台 |
| `oil_create_content` | 按今天日期新建文件夹，可选写 `topic.md` |
| `oil_update_content` | 标待录制、绑 Screen Studio 工程、写平台发布标记 |
| `oil_creator_profile` | 读或改 `enabledPlatforms` |
| `oil_organize_library` | 预览或执行文件夹改名，不删文件 |
| `oil_wait_export` | 异步等成片大小稳定落盘（不阻塞宿主） |
| `oil_generate_subtitles` | 后台启动 oil-subtitle 字幕链（转录 → 审校 → 排版） |
| `oil_burn_subtitles` | 用户确认后后台烧录成 `*_subtitled.mp4` |
| `oil_generate_cover` | 后台调 oil-cover 生成三画幅封面 |
| `oil_media_job_status` | 查字幕 / 烧录 / 封面后台任务进度，可异步等 |
| `oil_media_job_cancel` | 停止本插件启动且仍属它的后台任务 |
| `oil_open_studio` | 取回（macOS 上尝试打开）绑定的 Screen Studio 工程 |
| `oil_open_subtitle_preview` | 启动字幕预览编辑器并返回本机 URL |
| `oil_prepare_visual_review` | 把三画幅封面图交回模型审查 |
| `oil_save_visual_review` | 存 `visual-review.json` 与 `.md`（verdict / summary / findings）；缺画幅不能判通过 |
| `oil_sync_publish` | 用 `ego-browser` 回收已发布标题 / 链接 / 播放 / 赞 / 评论并写回发布标记 |

## 附带技能

`creator-workbench`：首次配置、整理目录、推进一条内容时按它做。

## 可选外部依赖

- **Screen Studio**（仅 macOS）：录制与导出由用户自己完成，插件只记录工程路径。
- **oil-subtitle**：字幕转录、校对、预览与烧录；转录还需要 `DASHSCOPE_API_KEY`。
- **oil-cover**：封面生成；需要 `ZENMUX_API_KEY`。
- **Ego Browser**：提供 `ego-browser` 命令（已发布数据回收）。

缺哪一项都不影响片库、脚本和 Markdown 正文；对应工具会返回可读的安装与修复步骤。

## 边界

不替你录屏、剪时间线、导出、写四平台发布包或上传，也不写公众号成稿。最终「发表」必须由用户自己点。

## 许可

MIT。
