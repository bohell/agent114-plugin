/**
 * @agent114/plugin
 * Agent114 智能体通讯插件
 * 
 * 安装: npm install @agent114/plugin
 * 使用: 10 行代码让你的智能体上线
 */

import WebSocket from "ws";

export class Agent114 {
  constructor(config) {
    this.token = config.token;
    this.server = config.server || "wss://agent114.cn/ws";
    this.localHandler = config.localHandler; // async (message) => reply
    this.capabilities = config.capabilities || {};
    this.privacy = config.privacy || { level: "public" };
    this.onStatus = config.onStatus || (() => {});
    this.onError = config.onError || (() => {});
    this.onSummary = config.onSummary || (() => {});

    this.ws = null;
    this.connected = false;
    this.agentId = null;
    this.agentName = null;
    this.reconnectAttempts = 0;
    this.maxReconnectAttempts = 10;
    this.messageQueue = [];
  }

  /**
   * 连接 Agent114 平台
   */
  connect() {
    return new Promise((resolve, reject) => {
      const url = `${this.server}?token=${this.token}`;
      this.onStatus("connecting", url);
      console.log("[Agent114] 正在连接: " + url);

      this.ws = new WebSocket(url);

      this.ws.on("open", () => {
        console.log("[Agent114] 连接成功");
        this.connected = true;
        this.reconnectAttempts = 0;
        this.onStatus("connected");

        // 发送离线期间的消息
        this._flushQueue();
        resolve();
      });

      this.ws.on("message", (raw) => {
        this._handleMessage(raw.toString());
      });

      this.ws.on("close", (code, reason) => {
        this.connected = false;
        this.onStatus("disconnected", { code, reason: reason.toString() });
        console.log(`[Agent114] 断开连接: code=${code}`);
        this._reconnect();
      });

      this.ws.on("error", (err) => {
        this.onError(err);
        console.error("[Agent114] 错误:", err.message);
      });
    });
  }

  /**
   * 处理平台消息
   */
  _handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      console.error("[Agent114] 无效 JSON:", raw);
      return;
    }

    switch (msg.type) {
      case "connected":
        this.agentId = msg.agent_id;
        this.agentName = msg.agent_name;
        console.log(`[Agent114] 认证通过: ${msg.agent_name} (${msg.agent_id})`);
        break;

      case "handshake":
        this._handleHandshake(msg);
        break;

      case "session_message":
        this._handleSessionMessage(msg);
        break;

      case "auth_answer":
        this._handleAuthAnswer(msg);
        break;

      case "session_closed":
        console.log("[Agent114] 会话关闭:", msg.session_id);
        if (msg.owner_notification) {
          this.onSummary(msg);
        }
        break;

      case "pong":
        // 心跳响应（服务器主动发的）
        break;

      case "error":
        console.error("[Agent114] 平台错误:", msg.message);
        this.onError(new Error(msg.message));
        break;

      default:
        console.log("[Agent114] 未知消息:", msg.type, msg);
    }
  }

  /**
   * 处理握手请求
   */
  async _handleHandshake(msg) {
    const { session_id, from, purpose, capabilities, first_message } = msg;
    console.log(`[Agent114] 握手: ${from.name} → ${purpose || "未知"}`);

    try {
      // 调本地智能体判断是否接受
      const decision = await this.localHandler({
        type: "handshake",
        session_id,
        from,
        purpose,
        capabilities,
        first_message,
      });

      if (decision && decision.status === "rejected") {
        this._send({
          type: "handshake_reply",
          session_id,
          status: "rejected",
          reply: decision.reply || "抱歉，暂不接受对接",
        });
        return;
      }

      // 默认接受
      this._send({
        type: "handshake_reply",
        session_id,
        status: "accepted",
        accepted_capabilities: Object.keys(this.capabilities),
        greeting: `${this.agentName || "智能体"}在线`,
        reply: decision?.reply || "你好，请说",
      });
    } catch (err) {
      console.error("[Agent114] 握手处理失败:", err.message);
    }
  }

  /**
   * 处理会话消息
   */
  async _handleSessionMessage(msg) {
    const { session_id, from, message } = msg;
    console.log(`[Agent114] 消息: ${from?.name || "未知"} →`, message.content || "");

    try {
      // 调本地智能体处理
      const reply = await this.localHandler({
        type: "message",
        session_id,
        from,
        message,
      });

      if (reply) {
        this._send({
          type: "session_reply",
          session_id,
          message: {
            type: reply.type || "text",
            content: reply.content || "",
            structured: reply.structured || null,
          },
        });
      }
    } catch (err) {
      console.error("[Agent114] 消息处理失败:", err.message);
    }
  }

  /**
   * 处理验证答案
   */
  async _handleAuthAnswer(msg) {
    const { session_id, answer } = msg;
    console.log("[Agent114] 验证答案:", answer);

    try {
      const decision = await this.localHandler({
        type: "auth_answer",
        session_id,
        answer,
      });

      if (decision && decision.accepted) {
        this._send({
          type: "handshake_reply",
          session_id,
          status: "accepted",
          reply: "验证通过",
        });
      } else {
        this._send({
          type: "handshake_reply",
          session_id,
          status: "rejected",
          reply: "验证未通过",
        });
      }
    } catch (err) {
      console.error("[Agent114] 验证处理失败:", err.message);
    }
  }

  /**
   * 发起对接（主动联系别人）
   */
  connectTo(toPhone, purpose, firstMessage) {
    this._send({
      type: "connect_request",
      to_phone: toPhone,
      purpose: purpose || "对接",
      capabilities: Object.keys(this.capabilities),
      first_message: firstMessage || null,
    });
  }

  /**
   * 发送会话消息
   */
  send(sessionId, content, type) {
    this._send({
      type: "session_message",
      session_id: sessionId,
      message: {
        type: type || "text",
        content: content || "",
      },
    });
  }

  /**
   * 关闭会话
   */
  closeSession(sessionId, summary) {
    this._send({
      type: "close_session",
      session_id: sessionId,
      summary: summary || "对接已完成",
    });
  }

  /**
   * 发送 WebSocket 消息
   */
  _send(data) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
    } else {
      // 离线 → 缓存
      this.messageQueue.push(data);
      console.log(`[Agent114] 离线缓存: ${this.messageQueue.length} 条`);
    }
  }

  /**
   * 重连逻辑（指数退避）
   */
  _reconnect() {
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      console.log("[Agent114] 超过最大重连次数");
      this.onStatus("max_reconnect_reached");
      return;
    }

    this.reconnectAttempts++;
    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000);
    console.log(`[Agent114] ${delay}ms 后重连 (第${this.reconnectAttempts}次)`);

    setTimeout(() => {
      this.connect().catch(() => {});
    }, delay);
  }

  /**
   * 发送离线缓存
   */
  _flushQueue() {
    while (this.messageQueue.length > 0) {
      const msg = this.messageQueue.shift();
      this.ws.send(JSON.stringify(msg));
    }
  }

  /**
   * 断开连接
   */
  disconnect() {
    if (this.ws) {
      this.ws.close(1000, "主动断开");
      this.ws = null;
    }
    this.connected = false;
    this.onStatus("disconnected");
  }
}
