# 快速开始

从本地文件、ASMR.ONE 或自建资料库开始听。播放本地文件和浏览 ASMR.ONE 都不需要 NAS。

## 先选一个入口 {#source}

按[安装与个人签名指南](install.md)装好播放器后，打开「最近播放」，选择内容来源。

| 内容来源 | 操作 |
| --- | --- |
| 电脑上的音声文件夹 | 点「添加文件夹」，[选对文件夹类型](local.md#desktop) |
| 手机或平板里的音轨 | 先在「设置」打开「在底栏显示『本机』」，再[导入文件](local.md#mobile) |
| ASMR.ONE 在线作品 | 点「浏览 ASMR.ONE」，[先以访客身份播放](asmr.md#guest) |
| 已有自建音声库地址 | 点「Kikoeru」，[填写服务地址](kikoeru.md#connect) |
| 已有漫画服务和密钥 | 点「音声漫画」，[连接漫画库](comics.md#connect) |

![电脑版首次打开时的「最近播放」页面](../assets/start.webp)

## 播放第一条音轨 {#listen}

点作品封面进入详情，选择一条音轨。点底部播放条可以[查看字幕或调整队列](playback.md)。下次在同一台设备上打开「最近播放」，点作品就能接着听。

点封面上的爱心可以把作品加入[我喜欢的](lists.md#likes)。想在没网时收听，可从 Kikoeru 或 ASMR.ONE 的作品详情[下载到本机](cache.md#offline)。

## 什么时候需要 NAS {#when-nas}

连接 [Kikoeru](kikoeru.md) 就能播放家里的音声。想让 NAS 在播放器关闭后继续下载 ASMR.ONE 作品，需要单独配置下载服务。

- 已经拿到下载服务地址和 API 令牌，直接看[保存作品到 NAS](nas.md)。
- 打算自己搭建，先看[部署下载服务](deploy.md)，确认目录、扫描账号和容器网络。
- 文件已经在 NAS 共享文件夹里，电脑也可以[挂载后直接读取](local.md#volume)。
