---
description: "为 Web GUI 增加自助注册与登录门禁，账号存于内置本地账号库；首次运行自动部署本地库并提示注册管理员，管理员登录无法进行时退回无门禁状态运行。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-login

[English](README.md) | 中文

## 概述

在 Web GUI 前面加一道注册/登录门禁。每个请求与 WebSocket 升级都先经过准入：本机回环地址、配置白名单内的 IPv4 地址，再校验有效会话；登录成功同时签发 GUI 自身的浏览器会话 cookie。账号库默认是首次使用时创建的 SQLite 文件，也可以改选配置好的 MySQL 表。配置缺失不算错误：首次运行会部署账号库，首个注册账号成为管理员（名字写入 `adminUsers`）并直接进入 hub。管理员登录无法进行时，门禁自行停用，避免部署被自己锁死。实验功能。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [开发备注](#dev-note)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

```sh
pnpm dsh plugin --profile web add @deepseek-ai/dsh-login
pnpm dsh web --no-open
```

打开打印出的 URL。全新部署时注册页会提示本地账号库刚创建、需要管理员账号；注册一个用户名与密码（8-128 位）后，首个账号成为管理员并立即登录进入 hub；开启 `requireApproval` 时，后续账号需等该管理员审批。

<a id="configuration"></a>
### 配置

`$DSH_HOME/dsh-login.json`（0600）保存部署配置。首次运行写入：

```json
{
  "db": { "table": "dsh_login" },
  "allowCidrs": ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"],
  "rejectProxyHeaders": true,
  "sessionTtlSec": 604800,
  "register": "open",
  "requireApproval": true,
  "adminUsers": [],
  "instances": { "root": "/srv/dsh-users", "portBase": 3100, "checkout": "/deepseek-harness", "isolation": "uid" }
}
```

| 字段 | 含义 |
| --- | --- |
| `db` | 账号库。不写 MySQL 字段 → Harness 主目录下的 SQLite 文件；`db.host` + `db.user` + `db.database` → 该 MySQL 表（需要可选依赖 `mysql2`）；`db.driver` 固定后端，`db.file` 指定 SQLite 绝对路径。只写一半的 MySQL 配置会直接报错。 |
| `adminUsers` | 管理员用户名。使用这些名字的账号在 hub 本身上登录；其他用户被交给各自的实例。首个注册账号会把名字写入这里。 |
| `allowCidrs` | 允许访问门禁的 IPv4 网段；回环地址始终放行。 |
| `rejectProxyHeaders` | 拒绝携带代理转发表头的请求，代理无法伪造来源地址。 |
| `register` | `open` 或 `disabled`。缺少管理员时注册仍会开放，以便完成部署。 |
| `disableFallback` | `true` 表示即使管理员登录无法进行也保留门禁。 |

管理员在 `adminUsers` 中加入新名字并注册该名字，即可增加管理员。空账号库的首个注册总是成为管理员，并把名字写入 `adminUsers`，之后登录都走 hub；已经存在账号但未配置管理员的账号库会在启动时收养最早的已批准账号，从而恢复在名字被记录之前完成注册的部署。

<a id="what-you-get"></a>
### 得到什么

- hub 上的 `/dsh-login/login`、`/dsh-login/register`、`/dsh-login/logout`、`/dsh-login/account`、`/dsh-login/users`、`/dsh-login/users/models`、`/dsh-login/enter`、`/dsh-login/state` 与 `/dsh-login/health`，以及每个普通用户实例上的 `/dsh-login/models` 与 `/dsh-login/account`。普通用户的页面请求经 `/dsh-login/enter` 继续：它会确保实例就绪并重新铸造 handoff，而不是直接跳到裸实例端口。
- 右侧边栏的管理员用户管理台：审批待注册账号、拒绝或删除账号、逐人允许/禁止自行设置模型，并可直接代管某用户的模型。删除账号会同时撤销其门禁会话并清除其个人实例。
- 每个普通用户实例上有受控的「我的模型」页。实例里原生的「设置 → 模型」被禁用，模型改动只能走管理员逐人开关控制的页面；未获批准时该页面与所有写接口返回 403（fail-closed），管理员仍可从用户管理台代管该用户的模型。
- 每个普通用户首次登录时自动供给的专属 `dsh web` 实例。

-----

<a id="understand-the-implementation"></a>
## 理解实现

[`cordis.patch.yml`](cordis.patch.yml) 在 `webServer` 与 `credentials` 之上插入一行。[`src/index.ts`](src/index.ts) 通过包装 web bundle 提供的 HTTP 服务器（`request` 与 `upgrade`）安装门禁，注册门禁自己的前缀路由，并用客户端连接所用的凭据签出 GUI 的浏览器会话 cookie。[`src/store.ts`](src/store.ts) 是内置账号库，[`src/store-mysql.ts`](src/store-mysql.ts) 是共享表，[`src/bootstrap.ts`](src/bootstrap.ts) 判断管理员登录当前处于什么状态。

门禁有两种状态。存在管理员账号时正常工作；否则在启动时以及每次登录尝试时检查：账号库不可达，或已配置管理员的密码校验失败，就会对整个服务关闭门禁，直到下一次管理员登录成功。`disableFallback` 会关掉这个开关。

按用户实例位于 `instances.root` 下，各自归属由用户名派生的 Linux 账号；实例的 `dsh-login.json` 为实例模式（无账号库、无会话文件），只接受用共享浏览器会话密钥签发的交接令牌。详见 [`src/instances.ts`](src/instances.ts)。

-----


<a id="dev-note"></a>
### 开发备注

`src/index.ts` 包装 Web bundle 提供的 HTTP 服务器（`request` 与 `upgrade`），因此门禁只能通过 Web 服务器已绑定的监听器到达应用；卸载该 fiber 会恢复原有监听器。`src/config.ts` 负责部署文件及其默认值，`src/bootstrap.ts` 负责首次运行与健康判断，`src/store.ts` 与 `src/store-mysql.ts` 是两种账号库。按用户实例的 profile 以本地 bundle 名 `dsh-login` 安装本包（`src/instances.ts`），与 profile 使用同一名称。

<a id="model-experience"></a>
## 模型体验

### 登录门禁

#### 模型看到什么

没有面向模型的内容：门禁在应用看到请求之前完成准入或拒绝，不注册工具、提示词段落或会话事件。登录、注册与账户页面只提供给人的浏览器，按用户实例的门禁则作为实例自身进程里的普通插件树运行。

#### Token 影响

门禁本身不占用模型输入 token。把普通用户交接给个人实例后，会话由该实例创建，其上下文属于实例组合的预设。

#### KV Cache 影响

无影响：准入不改变任何消息。新实例持有自己的缓存，hub 重启也不影响任何已有会话的缓存前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 按用户实例隔离（`instances.isolation: "uid"`）要求 hub 以 root 运行，且实例根目录可被租户账号穿越；`instances.isolation: "none"` 保留旧的单身份实例，仅供开发。
- 按用户实例在 `instances.isolation` 为 `"uid"` 时仅支持 POSIX：其依赖的是 Linux/macOS 的账号与进程模型，且 hub 须以 root 运行。Windows 上或单身份开发部署可把 `instances.isolation` 设为 `"none"`；此时每个用户实例仍以 hub 自己的 OS 账号运行，用户之间只靠进程与 `DSH_HOME` 隔离，而不是 OS 身份。uid 模式的拒绝发生在安装 profile 之前，因此登录会直接报告而不是等待供给完成。
- 供给会用 PATH 上的 `pnpm` 安装租户 profile；Windows 上该 shim 经 `cmd.exe` 执行，源码平面的实例则通过 tsx 的 `file://` URL 启动。
- 首次登录会触发租户的 `pnpm install`，该次登录需要等待安装完成。
- 个人实例只继承共享的浏览器会话密钥，不继承任何提供方凭据；每个用户自行配置模型访问。
- 逐人模型开关约束的是本插件的模型页面及其写接口，同时普通用户实例里原生的「设置 → 模型」被禁用。它是策略开关而不是硬沙箱：实例所有者仍可访问自己实例的 settings/credentials API。
- 个人实例绑定 hub 自身的监听地址，交接跳转也指向该地址，因此两者始终一致。把 hub 指向回环（`webserver.host: 127.0.0.1`）可让用户会话只留在本机；指向某个具体的局域网地址则提供给网络。实例无法在 hub 未绑定的地址上访问。
- 退回机制避免部署被坏掉的门禁锁死，代价是账号库持续不可达时，白名单网络内的应用会一直敞开，直到修复为止。
- 退回机制只撤掉本门禁，不撤掉 GUI 自身的浏览器会话校验：通过网络访问的部署，对从未持有启动令牌 cookie 的浏览器仍会返回 401，需重新打开 `dsh web` 打印的 URL。
