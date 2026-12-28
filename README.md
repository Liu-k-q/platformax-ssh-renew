# PlatforMAX SSH Renew

一个给 **Windows + PlatforMAX 单卡 Terminal** 用户的 Codex Skill。交互式环境到期后，它会等旧资源释放，再用相同的 GPU 型号、镜像和工作空间申请一个新环境。下次连接时，`connect` 会查询最新 SSH 端口。

例如，某个六小时作业在 14:00 到期。脚本会在截止前进入等待，确认旧作业已消失后申请一次。即使新作业还在排队，也不会再提交一份。时限取自平台，可以是六小时以外的其他值。

> **请先确认平台允许自动重新申请。** 每次重建都会重新占用 GPU 配额。旧 SSH 会话会断开，容器里的进程和内存不会迁移。把数据和检查点保存到持久卷。需要跨时限训练时，请优先使用平台的训练任务。

[下载独立技能包](https://github.com/Liu-k-q/platformax-ssh-renew/releases/latest) · [技能说明](skills/platformax-ssh-renew/SKILL.md) · [测试](test/) · [MIT 许可](LICENSE)

## 先试一下

**在 Codex 中安装**。把下面这段话发给 Codex。

```text
请用 $skill-installer 从 https://github.com/Liu-k-q/platformax-ssh-renew/tree/main/skills/platformax-ssh-renew 安装技能。安装后先运行 demo，暂不登录、创建作业或注册计划任务。
```

安装后可在下一轮直接发送这段请求。

```text
请用 $platformax-ssh-renew 检查当前作业的截止时间、工作空间和 SSH 端口。先只检查。
```

**不依赖 Codex 也能运行**。从 [Releases](https://github.com/Liu-k-q/platformax-ssh-renew/releases/latest) 下载技能 ZIP，解压到一个固定目录。在包含 `SKILL.md` 的目录打开 PowerShell，运行以下命令。仓库克隆用户先进入 `skills\platformax-ssh-renew`。

```powershell
.\platformax.cmd demo
```

离线演示只需 Node.js 20 或更高版本，不访问网络、不写配置、不占用 GPU。示例输出如下。

```text
1/4  模拟 Terminal 运行中，SSH 端口 22001。
2/4  已到期，旧作业仍在列表，等待回收。
3/4  两次空列表确认后提交一次，等待调度。
4/4  模拟 SSH 已就绪，端口 22002。未访问真实平台。
```

## 适用条件

- Windows，Node.js 20+，Windows PowerShell 5.1。自动调度使用任务计划程序，连接使用 Windows OpenSSH 客户端。无需 npm 安装依赖。
- 已经有一个正在运行的本人 PlatforMAX 交互式 Terminal 作业，使用一张完整 GPU 和一个对外映射到容器 22 端口的 SSH 服务。
- 平台支持用户名与密码登录，提供兼容的交互式作业接口、时间戳和镜像配置。SSH 入口与平台使用同一主机名。需要能读取原 Terminal 认证设置才能自动重建。
- 当前版本不支持单点登录、验证码、多卡或分片、额外端口、自定义挂载、指定节点和自定义启动参数。不同学校或集群的接口可能不同，先用 `check` 检查。

## 首次配置和使用

下列命令从技能目录执行。如果想把状态放在其他磁盘，请在运行任何命令前设置 `$env:PLATFORMAX_HOME = 'D:\PlatforMAX\state'`，并在以后的终端中沿用相同路径。默认使用当前用户目录下的 `.platformax-ssh-renew`。不要把状态目录放进代码仓库。

```powershell
.\platformax.cmd setup
.\platformax.cmd check
```

在自己的终端中输入网址、平台账号、SSH 用户名和登录密码。可粘贴平台作业列表 URL，脚本只保留站点来源。优先使用 HTTPS。若平台仅提供 HTTP，会话和 Terminal 密码可能在传输中泄露，只有在可信内网中输入 `HTTP` 才会继续。不要把密码发给 Codex。

检查显示的项目、GPU、镜像、工作路径和到期时间后，**选一种模式**。第一次建议用 `once`。同一个账号只运行一套续接工具。

| 命令 | 用途 |
| --- | --- |
| `.\platformax.cmd once` | 到期续接一次，确认 SSH 就绪后停止 |
| `.\platformax.cmd loop` | 每次到期后续接，直到手动停用或触发保护 |
| `.\platformax.cmd once --foreground` | 在当前终端等待并续一次，不注册计划任务。持续模式也支持此选项 |
| `.\platformax.cmd status` | 查看本机开关、最近记录和调度状态，不访问服务器 |
| `.\platformax.cmd check` | 实时查询平台并核实 SSH，更新独立的 `ssh_config`，不增删作业 |
| `.\platformax.cmd connect` | 重新核实端口，再启动 SSH。主机指纹变化时先向平台核实 |
| `.\platformax.cmd stop` | 停止本地续接，注销本工具的调度，保留当前服务器作业 |

**旧作业到期后仍占用名额怎么办？** 默认只等平台自行回收。若你有权主动清理且确认所有持久数据已保存，可以在启动时选择 `.\platformax.cmd once --release-expired` 或 `.\platformax.cmd loop --release-expired`。开启后，逾期 45 秒仍在列表的原作业可能被释放，包括仍显示 Running 的作业。脚本先复查 UID、资源配置、起止时间和镜像保存状态。变更模式、手动释放、切换账号或移动技能目录前，先运行 `stop`。

## 后台与故障处理

Windows 计划任务按当前用户登录身份每分钟运行。到期前最后约一分钟会等待到平台截止时间。电脑须开机、已登录、未休眠、可访问平台。浏览器和 Codex 可以关闭。排队和启动会产生连接空档。在无法注册计划任务的环境中，可以改用 `--foreground` 并保持终端打开。

| 现象 | 程序的处理和下一步 |
| --- | --- |
| 旧作业残留、正在保存镜像 | 等待释放。默认不会删除旧作业 |
| 平台明确报告配额不足 | 间隔 1、2、4、8、10、10 分钟复查，达到上限后停止 |
| 申请超时或回执不明 | 按提交前保存的新名称核对列表，不盲目重发。15 分钟后仍查不到则停止，请在平台核实 |
| 其他作业出现、身份或配置变化 | 停止操作，确认正确的唯一作业后再启动 |
| 作业提前消失、错过一个完整时限 | 不补建历史作业。查看平台状态并重新绑定 |
| 网络异常、接口响应异常 | 不把错误当成空列表。查看 `status` 和本地 `events.log` |
| 修改了登录信息 | 运行 `stop`，再运行 `setup`、`check` 并选择模式 |

网站登录信息、会话和作业快照由 Windows 当前用户 DPAPI 加密保存。连接配置和状态记录包含主机、作业名和端口，请勿公开本地状态目录。程序不会改写全局 SSH 配置。要移除本地数据，先 `stop` 并确认关闭，再删除专用状态目录。

## 开发与验证

在仓库根目录运行 `node --test`。测试使用合成作业和本机回环模拟服务，覆盖登录、过期会话、单卡约束、超时、排队、提交去重和 SSH 更新。Windows 还会测试 DPAPI 和互斥锁。模拟测试无法证明你的平台接受同样的创建和释放请求。

本项目是独立的社区工具，与 PlatforMAX 厂商无隶属关系。按 [MIT 许可](LICENSE) 发布。
