# Cocos Runtime Inspector

在浏览器里调试 Cocos Creator 2.4.x / 3.x 游戏的 Chrome 扩展：查看节点树与运行时统计、直接编辑属性、在画面上拾取和操作节点、对比快照差异。

![工作台面板](preview-code.png)

<p align="center"><img src="popup.png" width="300" alt="扩展弹窗" /></p>

## 功能

**检查**
- 节点树：按名称或组件搜索、展开 / 折叠、拖动调整层级
- 运行时统计：节点数、活跃节点 / 渲染组件、DrawCall（2.4 支持逐节点 DC）
- 暂停 / 继续游戏，性能采样，资源引用查看，触摸布局诊断

**编辑**
- 修改 Transform、激活状态和组件可写属性，支持数组 JSON 编辑与 SpriteFrame 原图预览
- 多选、批量编辑、对齐与分布、框选、参考线吸附
- 复制 / 粘贴节点子树
- 全局撤销 / 重做（最多 120 步）
- 快照基准与差异对比，可导出 JSON

**画面操作**
- `Q` 拾取 · `W` 移动 · `E` 旋转 · `R` 缩放 · `T` 矩形 · `Y` 综合变换 · `Esc` 退出
- `F8` 显示 / 隐藏工作台

## 安装

1. 打开 `chrome://extensions/`，开启「开发者模式」。
2. 点击「加载已解压的扩展程序」，选择包含 `manifest.json` 的本仓库目录。
3. 打开游戏预览或 Web 构建页面，点击扩展图标，选择「开启 Runtime Inspector」。

> Chrome 稳定版会拦截未上架的 `.crx`，请用上面的“加载已解压”方式安装。更新后在扩展卡片点「重新加载」，再刷新游戏页面。

## 兼容性

| 功能 | Creator 2.4.x | Creator 3.x |
| --- | --- | --- |
| 节点树、属性编辑、快照、撤销、暂停 | 支持 | 支持 |
| 逐节点 DrawCall | 支持（WebGL） | 显示设备 DrawCall |
| 画面拾取与变换 | 2D 相机 | UI / 3D 射线 |

适用于浏览器预览、`web-desktop`、`web-mobile` 构建，不支持微信小游戏或原生客户端。

## 开发

无需构建，修改源码后在扩展管理页点击「重新加载」即可。控制台 API 可通过 `CCStats` 调用，常用如 `CCStats.snapshot()`、`CCStats.inspect('Canvas/main')`、`CCStats.set(...)`、`CCStats.undo()`。项目结构：`manifest.json`（扩展配置）、`background.js`（自动注入）、`popup.*`（弹窗）、`cocos-runtime-stats.js`（注入的工作台）。

## AI 生成声明

本项目的代码、文档与测试均由 AI 生成，由 unjae233 发布和维护。项目按“现状”提供，使用前请自行审阅并验证。

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
