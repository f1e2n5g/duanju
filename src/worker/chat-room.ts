import { DurableObject } from "cloudflare:workers";

/**
 * 聊天室实时推送（每个会话一个实例）：
 * - 打开聊天页的成员连上 WebSocket（Worker 先核对登录与成员身份，再转进来，标签为 user_id）
 * - 发消息走 HTTP（写 D1），写完 Worker 调用 /broadcast，这里把事件推给所有在线连接
 * - 用休眠 WebSocket（acceptWebSocket），没人说话时不计时长费用
 * - 连接上的客户端可发 {"t":"typing"} 告诉别人“正在输入”，或 {"t":"ping"} 保活
 */
export class ChatRoom extends DurableObject {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      if (req.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
      const uid = url.searchParams.get("uid") ?? "";
      const name = url.searchParams.get("name") ?? "";
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server, [uid]);
      server.serializeAttachment({ uid, name });
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/broadcast" && req.method === "POST") {
      const body = await req.text();
      // ?to=uid1,uid2：只推给这几个人（例如领红包的灰色提示只给领的人和发的人）
      const to = (url.searchParams.get("to") ?? "").split(",").filter(Boolean);
      const sockets = to.length ? to.flatMap((u) => this.ctx.getWebSockets(u)) : this.ctx.getWebSockets();
      for (const ws of sockets) { try { ws.send(body); } catch { /* 已断线 */ } }
      return new Response("ok");
    }
    if (url.pathname === "/online") {
      const uids = [...new Set(this.ctx.getWebSockets().map((w) => (w.deserializeAttachment() as { uid?: string } | null)?.uid).filter((u): u is string => !!u))];
      return Response.json({ uids });
    }
    if (url.pathname === "/kick" && req.method === "POST") {
      const uid = url.searchParams.get("uid") ?? "";
      for (const ws of this.ctx.getWebSockets(uid)) { try { ws.close(4003, "removed"); } catch { /* */ } }
      return new Response("ok");
    }
    return new Response("not found", { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string" || message.length > 200) return;
    let m: { t?: string } = {};
    try { m = JSON.parse(message); } catch { return; }
    if (m.t === "ping") { ws.send('{"t":"pong"}'); return; }
    if (m.t === "typing") {
      const me = ws.deserializeAttachment() as { uid: string; name: string } | null;
      if (!me) return;
      const out = JSON.stringify({ t: "typing", uid: me.uid, name: me.name });
      for (const other of this.ctx.getWebSockets()) if (other !== ws) { try { other.send(out); } catch { /* */ } }
    }
  }

  async webSocketClose(ws: WebSocket, code: number) {
    try { ws.close(code === 1005 ? 1000 : code, "bye"); } catch { /* 已关闭 */ }
  }

  async webSocketError(ws: WebSocket) {
    try { ws.close(1011, "error"); } catch { /* */ }
  }
}
