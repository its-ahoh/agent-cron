# agent-cron

[English](README.md) | **中文**

给多个 AI agent 共用的 always-on 小服务。
设计参考 [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents)。设计和取舍见 [PLAN.md](PLAN.md)（英文）。

agent 平时睡觉。服务每分钟看一眼。有事才叫醒，没事跳过，不花 token。

- 零依赖。只要 Node ≥ 22.13（用自带的 `node:sqlite`）。
- 数据全在一个文件：`~/.agent-cron/agent-cron.db`。每次叫醒的 prompt 和输出在 `~/.agent-cron/runs/`。

## 三样东西

| 东西 | 是什么 | 命令里叫 |
|---|---|---|
| 闹钟 | 「什么时候去看一眼」 | timer |
| 信 | 「现在就该做的事」，放在信箱（队列）里 | event |
| 叫醒 | 把信打包成 prompt，跑一次 agent | run |

闹钟不直接叫 agent。闹钟到点（而且门槛通过）只往信箱放一封信。agent 只从信箱拿活。

## 装

```sh
git clone https://github.com/its-ahoh/agent-cron.git
cd agent-cron
npm link                       # 之后有 agent-cron 命令。不想 link 就用 ./bin/agent-cron.js
agent-cron connect claude      # 连上一个 agent
agent-cron service install     # macOS：开机自启，挂了自己重启
agent-cron skill install       # skill 装到 ~/.claude/skills/agent-cron
```

- 从 npm 装，代替前三行：`npm install -g @ahoh.tech/agent-cron`。命令还是 `agent-cron`。
- 别的 agent：`agent-cron connect codex`，或 `agent-cron connect 名字 --command "<从 stdin 读 prompt 的命令>"`。
- 给 agent 指定干活的文件夹和时限：`--cwd <目录>`、`--timeout 30m`。
- 别的 agent 的 skill 目录：`agent-cron skill install --dir <目录>`。
- 改了 `skill/agent-cron/SKILL.md` 要重新 `agent-cron skill install`。
- 改了 `src/` 要重启服务：`launchctl kickstart -k gui/$(id -u)/com.agent-cron.daemon`。

## 加闹钟

```sh
agent-cron add --in 2h --name "PR 跟进" --prompt "去看 PR 42 的评论并处理"
agent-cron add --every 30m --check 'test -n "$(ls ~/inbox)"' --prompt "整理 ~/inbox"
agent-cron add --cron "0 9 * * 1-5" --prompt "总结昨天的 commit"
agent-cron add --expires 3h --check '! gh pr checks 42 | grep -q pending' --prompt "CI 跑完了，去看结果"
```

| 选项 | 意思 |
|---|---|
| `--in 30m` / `--at 09:00` | 一次性。不写时间 = 一分钟内 |
| `--every 15m` / `--cron "0 9 * * 1-5"` | 循环。cron 是 5 段，本地时间 |
| `--tz Asia/Shanghai` | `--cron` 或 `--at HH:MM` 按这个时区的钟来算，不按本机的。夏令时会跟着变 |
| `--check "<命令>"` | 门槛。exit 0 才叫醒 agent，命令的输出一起给它。不通过就跳过，不花 token |
| `--expires 6h` | 过期就不再查 |
| `--max-fires N` | 循环的最多响几次 |
| `--max-attempts N` | 失败后总共试几次。默认 3，最多 20 |
| `--no-retry` | 等于 `--max-attempts 1`。危险的事用这个 |
| `--agent <名字>` | 给谁。只连了一个 agent 时可以不写 |
| `--name "标题"` | 好认的名字 |

一次性的闹钟带 `--check` 时，会每分钟查一次，直到通过为止。记得加 `--expires`。

不经过闹钟，直接放一封信：`agent-cron push --prompt "..."`。带 `--source <来源> --id <编号>` 时，同一个编号只收一次。

## 每分钟做什么

1. 收尾：上次的 run 结束了没？超时就杀掉。
2. 找到期的闹钟。过期的标 `expired`。
3. 有 `--check` 就跑。不通过就跳过。
4. 通过的写一封信进信箱。
5. 信箱有信、这个 agent 没在跑 → 把等着的信打包（最多 20 封），叫醒一次。

队列的规矩：先来先做；每个 agent 一条队，同时只跑一个；不同 agent 互不挡路；没有优先级。
agent 跑完后，下一批要等下一分钟那次检查。

## 状态

| | 状态 |
|---|---|
| 闹钟 | `active` 排着 · `paused` 暂停 · `done` 跑完 · `expired` 过期 · `cancelled` 取消 |
| 信 | `pending` 等着 · `paused` 扣住 · `parked` 等你回答 · `running` 在做 · `done` 做完 · `failed` 放弃 |
| 叫醒 | `running` · `done` · `failed` 报错退出 · `lost` 崩了 · `timeout` 超时 |

暂停有两种：`agent-cron pause <闹钟id>`（不再往信箱放信）和 `agent-cron pause-event <信id>`（信留在信箱，但不叫醒 agent）。
恢复是 `resume` 和 `resume-event`。

## 被叫醒的 agent 该做的四件事

这四样是给 agent 用的。skill 和叫醒的 prompt 里都教了。

**1. 逐封报告结果**

```sh
agent-cron event done 12
agent-cron event fail 13 --note "API 返回 503"
```

报过的信有自己的结果。没报的才跟着整次 run 的结果走。这样一封失败不会拖累同一批的别的信。
agent 只能报自己这一趟的信。

**2. 用账本，别把一件事做两次**

agent 可能做完事（比如 merge 了）还没报告就崩了。重试时它什么都不记得。

```sh
if agent-cron action begin merge-pr-42; then   # exit 0 = 没人做过，去做
  gh pr merge 42 --squash
  agent-cron action done merge-pr-42
fi
```

重试时 `action begin` 会返回：`10` = 已经做完，跳过；`11` = 上次开始了但没说做完，先去真实系统里查。
重试的 prompt 会写明「这是重试」，并列出上次登记过的动作。

账本只在 agent 真的用它时才有用。拿不准就给任务加 `--no-retry`。

**3. 自己定不了，就问人**

```sh
agent-cron event ask 12 --question "现在合并 PR 42 吗？" --option "合并" --option "等 CI"
```

这封信会被**停靠**（parked）：它离开队列，在你回答之前不会叫醒任何 agent。

```sh
agent-cron events --parked            # 哪些在等你，问的是什么
agent-cron answer 12 --text "等 CI"   # 回到信箱；下一趟会看到你的回答
```

- 提问不算失败，也不占尝试次数。设了 `--no-retry` 的信，回答之后照样有一次真正的尝试。
- 只有正在处理这封信的那一趟能停靠它。只有人能回答，被叫醒的那一趟不能自己答。
- 下一趟是全新的会话。之前的每个问题和回答都会写进它的 prompt。
- 信被停靠了不会有人告诉你，除非你加一个 `event-parked` 钩子（见下文）。
- 一个问题最多 2000 个字符，最多 10 个选项。
- 停靠的信会一直等。不打算回答的，用 `agent-cron rm-event <id>` 删掉。

**4. 过会儿再来**

```sh
agent-cron followup --in 2h --name "回头看 PR" --prompt "再看一次 PR 42 的 CI"
```

`followup` 是 agent 给自己排任务的唯一入口，天生很窄：

- 只能一次性（`--in` 或 `--at`）。没有 `--every`、`--cron`。
- 没有 `--check`，所以跑不了别的命令。
- 只能加给自己，只能在被叫醒的那一趟里用。
- 最少 1 分钟后，最多 30 天内。同时最多 5 个在等。24 小时内最多加 20 个。

上限用环境变量改：`AGENT_CRON_FOLLOWUP_MAX_PENDING`、`AGENT_CRON_FOLLOWUP_MAX_PER_DAY`。

## 权限

agent 是没人看着跑的。没人点「批准」，所以需要批准的操作一律被拒。

`claude -p` 默认：能读工作文件夹里的文件、能搜索、能跑 `ls` / `cat` / `grep` 这类只读命令。
不能改文件，不能跑有后果的命令，不能用需要批准的工具。
（见 Claude Code 文档的 [permissions](https://code.claude.com/docs/en/permissions) 和 [headless](https://code.claude.com/docs/en/headless)。）

要多放什么，写进 connect 的命令里。建议至少放上面那三样：

```sh
agent-cron connect claude --command "claude -p --allowedTools 'Bash(agent-cron event:*)' 'Bash(agent-cron action:*)' 'Bash(agent-cron followup:*)'"
```

规矩：

- **不要放行整个 `agent-cron`，也不要放行 `agent-cron add`。** `--check` 的命令是后台服务用你的完整权限跑的。放行它就等于 agent 能跑任何命令。
- 一个活一个 agent。用 `--cwd` 把它关在一个文件夹里。命令一条条放行，写到最窄。
- 放行了 merge、push、发消息这类之后，给这些任务加 `--no-retry`。
- 不要用「跳过所有权限检查」的开关。
- 循环的、带门槛的闹钟，只由人来加。

## 钩子：出事了告诉我

不加钩子，失败了没人告诉你。钩子就是「出了某件事，服务就跑你给的一条命令」。命令干什么你说了算：发消息、写文件、调 webhook。

```sh
agent-cron hook add --on event-failed --name "告诉我" \
  --command 'curl -fsS -X POST -d "$AGENT_CRON_SUMMARY" https://example.com/notify'
agent-cron hook test 1          # 马上用一条假通知跑一次
agent-cron hook list            # 还有：hook enable|disable|rm <id>
```

| `--on` | 什么时候跑 |
|---|---|
| `event-failed` | 一封信被放弃了（次数用完，或设了 `--no-retry`）。还会重试的失败不算 |
| `event-done` | 一封信做完了 |
| `event-parked` | agent 停下来问你一件事。问题在 `AGENT_CRON_QUESTION` 里 |
| `timer-expired` | 带门槛的闹钟过期了，一次都没触发 |

你的命令能从环境变量拿到这些，完整细节（含每一次尝试）以 JSON 从标准输入给：

`AGENT_CRON_HOOK`、`AGENT_CRON_SUMMARY`（一句人话）、`AGENT_CRON_TITLE`、`AGENT_CRON_REASON`、`AGENT_CRON_AGENT`、`AGENT_CRON_EVENT_ID`、`AGENT_CRON_TIMER_ID`、`AGENT_CRON_TRIES`、`AGENT_CRON_QUESTION`。

要知道的：

- 钩子由后台服务跑，事情发生后一分钟内。
- 只有人能加钩子。钩子用你的完整权限跑，所以不许 agent 加。
- 标题和原因是 agent 写的。它们只作为环境变量和输入传给你的命令，不会成为命令的一部分。用的时候加引号（`"$AGENT_CRON_REASON"`），不要 `eval`。
- 钩子只试一次，限时 30 秒。失败了记在 `agent-cron log` 里，正事照常进行。

## 查看

| 命令 | 看什么 |
|---|---|
| `agent-cron status` | 服务活着吗，有多少在等、暂停、失败 |
| `agent-cron agents` | 有哪些 agent，各用什么命令 |
| `agent-cron list [--all]` | 闹钟 |
| `agent-cron show <id>` | 一个闹钟的全部细节：时间、门槛、重试规则、prompt、谁加的、历史 |
| `agent-cron events [--all]` | 信箱 |
| `agent-cron events --failed` | 放弃了的信，带最后的原因 |
| `agent-cron show-event <id>` | 一封信的全部经过：每一次尝试、结果、原因 |
| `agent-cron runs` | 每次叫醒 |
| `agent-cron show-run <id>` | 某次的 prompt 和 agent 的全部输出 |
| `agent-cron log [-n 30]` | 流水账：触发、跳过、运行 |
| `agent-cron action list` | 账本 |
| `agent-cron hook list` | 你的钩子 |

**失败原因**：每封信的每一次尝试都会记下结果、原因、哪次 run、时间。
agent 没报就出事的，服务会自己写原因（崩了、超时、退出码）。

**给程序用**：加 `--json` 就输出数据，不输出文字。上表的每条命令都支持，`add` 和 `push` 也支持（输出刚建的那一条；重复的 `push` 输出 `null`）。
时间是 1970 年以来的毫秒数。每封信带 `tries`（真正试了几次，提问不算）和 `qa`（它的问题和回答）。
出错时仍然往 stderr 写文字，退出码是 1。

## 清理

| 命令 | 做什么 |
|---|---|
| `agent-cron rm <闹钟id>` | 取消一个闹钟 |
| `agent-cron rm-event <信id>` | 删一封信（正在做的删不了） |
| `agent-cron clean [--older 7d]` | 删掉已结束的东西。等着的、暂停的不动。**失败的信和它们的日志会留着** |
| `agent-cron clean --failed` | 连失败的也删 |
| `agent-cron rm-agent <名字>` | 删掉一个 agent 和它的全部东西 |
| `agent-cron disconnect <名字>` | 只是不再叫醒它，东西保留 |
| `agent-cron service uninstall` | 卸掉后台服务，数据保留 |

## 其他

- 不开服务也能试：`agent-cron daemon` 在前台跑；`agent-cron tick` 马上查一轮并等 agent 跑完。
- check 命令要快、只读。超过 30 秒算不通过。
- 一次 run 默认限 30 分钟。
- 环境变量：`AGENT_CRON_HOME`（数据目录）、`AGENT_CRON_TICK_MS`（默认 60000）、`AGENT_CRON_MAX_ATTEMPTS`（默认 3）、`AGENT_CRON_CHECK_TIMEOUT_MS`（默认 30000）。
  后台服务是 macOS 启动的，读不到你终端里设的变量。
- 被叫醒的 agent 会拿到 `AGENT_CRON_AGENT`、`AGENT_CRON_RUN_ID`、`AGENT_CRON_EVENT_IDS`。
- 闹钟最多会晚一分钟：服务一分钟查一次。
- 全部命令：`agent-cron help`。

## 当库用

一个程序可以把闹钟存在 agent-cron 里，活自己干，不用后台服务，也不用命令。
安装：`npm install @ahoh.tech/agent-cron`。
它要有自己的数据目录，还要有一行 agent 来拥有这些闹钟。

```js
import { openStore, connectAgent, addTimer, cancelTimer, listTimers, nextCron, fireDueTimers, takeEvents } from '@ahoh.tech/agent-cron';

const store = openStore('/path/to/my-app/agent-cron');
connectAgent(store, { name: 'my-app', command: 'true' });   // 这条命令永远不会跑

const spec = '0 9 * * 1-5';
addTimer(store, { agent: 'my-app', name: 'report', prompt: 'report', kind: 'cron', spec, tz: 'Asia/Shanghai',
  nextDueAt: nextCron(spec, Date.now(), 'Asia/Shanghai') });

setInterval(async () => {
  await fireDueTimers(store);                        // 到点的闹钟往信箱放信
  for (const e of takeEvents(store, 'my-app')) {     // 每封信只交出去一次
    console.log('到点：', e.title, new Date(e.due_at));
  }
}, 30_000);
```

- `takeEvents` 交出去的信会直接关掉。之后的活归程序自己管：不重试，也不记 run。
- 几个进程可以共用一个目录。每封信还是只会交给其中一个。
- `e.due_at` 是闹钟本来该响的时间。到点时程序没开，这封信会晚到一次，程序可以选择丢掉。
- 用 `store.tx(() => { ... })` 把几步改动包在一起，两个进程就不会加出两个一样的闹钟。
- `cleanFinished(store, { before })` 删掉旧的已完成记录。隔一阵调一次。
- `store.setMeta(key, value)` 和 `store.getMeta(key)` 存程序自己的小记录，比如心跳，让它的几个进程知道谁还活着。key 用程序名开头。
- `require('@ahoh.tech/agent-cron')` 也行（Node 22.13 及以上）。自带类型。

## 测试

```sh
npm test
```
