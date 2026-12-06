# 安装：付鹏（MCPFuPeng）

给安装这份 skill 的人看；模型运行时只读 `SKILL.md`。

## 1. 放置

把 `SKILL.md` 放到 `~/.agents/skills/vcp-mcpfupeng/SKILL.md` —— Codex 与 Kimi 自动发现该目录。
Claude Code 读 `~/.claude/skills/`，链同一份即可：

```bash
ln -s ~/.agents/skills/vcp-mcpfupeng ~/.claude/skills/vcp-mcpfupeng
```

项目级等价路径：`<project>/.agents/skills/…` 与 `<project>/.claude/skills/…`。

## 2. 凭据（绝不内联）

网关凭据是 bearer secret。不要写进这份 skill、仓库文件或 shell history——
从客户端的 secret store 读取，并以环境变量 `AGENT_GATEWAY_TOKEN` 引用。
可使用绑定该 agent 的凭据，也可使用兼容保留的未绑定 legacy 共享 key；两种模式都必须按 `SKILL.md` 显式传 `agentId`。新部署仍建议绑定该 agent，scope 取最小集 `gateway:read,gateway:execute`。

## 3. 注册 MCP server

三种客户端选其一；token 一律从环境变量读，明文不进任何配置文件。

### Claude Code（`.mcp.json` 或 `claude mcp add --transport http`）

```json
{
  "mcpServers": {
    "vcp-agent-gateway": {
      "type": "http",
      "url": "http://10.126.126.2:6005/mcp",
      "headers": {
        "Authorization": "Bearer ${AGENT_GATEWAY_TOKEN}"
      }
    }
  }
}
```

### Codex（`~/.codex/config.toml`）

```toml
[mcp_servers.vcp-agent-gateway]
url = "http://10.126.126.2:6005/mcp"
http_headers = { "Authorization" = "Bearer ${AGENT_GATEWAY_TOKEN}" }
```

### Kimi（`.kimi-code/mcp.json`）

```json
{
  "mcpServers": {
    "vcp-agent-gateway": {
      "url": "http://10.126.126.2:6005/mcp",
      "bearerTokenEnvVar": "AGENT_GATEWAY_TOKEN"
    }
  }
}
```

## 4. 验证

```bash
curl -s --noproxy '*' -H "Authorization: Bearer $AGENT_GATEWAY_TOKEN" \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -X POST "http://10.126.126.2:6005/mcp" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"smoke","version":"1.0"}}}'
```

绑定凭据的返回 `instructions` 应出现 `MCPFuPeng`；未绑定凭据或 legacy 共享 key 可能返回通用文案，这是预期行为，后续调用必须显式携带 `agentId: "MCPFuPeng"`。

## 出处

- guidance revision：`sha256:1698eb95277fa4f520718bcfe3ae59ed7bb2554e69b2ed1b3595da8dfe50ab39`
- 生成时间：`2026-12-06T04:19:19.786Z`

本文件与 `SKILL.md` 由网关按 guidance 渲染生成，不要手改——改配置后重新导出。