import {
  STREAMING_CARD_ELEMENT_ID,
  buildFailureCard,
  buildFinalCard,
  buildInitialStreamingCard,
  buildMarkdownReplyChunks,
  buildStreamingCardContent
} from "./feishuCardBuilder.js";
import {
  extractReplyAttachments,
  resolveReplyAttachments,
  sendReplyAttachments as sendReplyAttachmentsViaBridge
} from "./feishuAttachments.js";
import { FlushController } from "./flushController.js";
import { cleanCodexCliNoise, describeCodexEvent, summarizeText, withDeadline } from "./utils.js";

function encodePostMessage(markdown) {
  return JSON.stringify({
    zh_cn: {
      content: [[{ tag: "md", text: markdown }]]
    }
  });
}

function encodeInteractiveCard(card) {
  return JSON.stringify(card);
}

function extractApiCode(error) {
  return error?.response?.data?.code ?? error?.code ?? null;
}

function isRateLimitError(error) {
  return extractApiCode(error) === 230020;
}

function checked(response) {
  if (response?.code && Number(response.code) !== 0) throw Object.assign(new Error("飞书拒绝消息请求"), {code:response.code});
  return response;
}
const warn = (message, error) => console.warn(message, Number(extractApiCode(error)) || "transport");

function buildCardKitPayload(cardId) {
  return JSON.stringify({
    type: "card",
    data: {
      card_id: cardId
    }
  });
}

export function createFeishuRunReporter({ client, config, context, attachmentHelpers = {}, heartbeatMs = 12000, timeoutMs = 7000 }) {
  const parseReplyAttachments = attachmentHelpers.extractReplyAttachments || extractReplyAttachments;
  const prepareReplyAttachments = attachmentHelpers.resolveReplyAttachments || resolveReplyAttachments;
  const sendReplyAttachments = attachmentHelpers.sendReplyAttachments || sendReplyAttachmentsViaBridge;
  let reactionId = "";
  let statusText = "Queued";
  const startedAt = Date.now();
  const progressLines = [];
  const answerItems = new Map();
  let finalized = false;
  let heartbeat, receipt;
  const bounded = work => withDeadline(work, timeoutMs, "飞书未及时确认消息操作");
  let createMessagePromise = null;
  let operationChain = Promise.resolve();

  const cardState = {
    mode: config.feishu.streamingCardEnabled ? "pending" : "patch",
    messageId: "",
    cardId: "",
    sequence: 0
  };

  const flush = new FlushController(async () => {
    await ensureCardReady();
    await performFlush();
  });

  const queueOperation = (fn) => {
    operationChain = operationChain.catch(() => {}).then(fn);
    return operationChain;
  };

  const buildReporterState = () => ({
    statusText,
    startedAt,
    progressLines,
    answerText: [...answerItems.values()].join("\n\n")
  });

  const pushLine = (line) => {
    const normalized = summarizeText(line, 200);
    if (!normalized) {
      return;
    }

    if (progressLines[progressLines.length - 1] === normalized) {
      return;
    }

    progressLines.push(normalized);
    if (progressLines.length > config.feishu.progressMaxLines) {
      progressLines.splice(0, progressLines.length - config.feishu.progressMaxLines);
    }
  };

  const setReaction = async (emojiType) => {
    if (!emojiType) {
      return;
    }

    try {
      const response = await withDeadline(client.im.v1.messageReaction.create({
        path: {
          message_id: context.messageId
        },
        data: {
          reaction_type: {
            emoji_type: emojiType
          }
        }
      }), Math.min(timeoutMs,2000), "飞书表情超时");

      const previousReactionId = reactionId;
      reactionId = response?.data?.reaction_id || reactionId;

      if (previousReactionId && previousReactionId !== reactionId) {
        await withDeadline(client.im.v1.messageReaction.delete({
          path: {
            message_id: context.messageId,
            reaction_id: previousReactionId
          }
        }), Math.min(timeoutMs,2000), "飞书表情超时");
      }
    } catch (error) {
      warn("Failed to update reaction", error);
    }
  };

  const replyInteractiveCard = async (card) => {
    return client.im.v1.message.reply({
      path: {
        message_id: context.messageId
      },
      data: {
        msg_type: "interactive",
        content: encodeInteractiveCard(card)
      }
    });
  };

  const replyCardByCardId = async (cardId) => {
    return client.im.v1.message.reply({
      path: {
        message_id: context.messageId
      },
      data: {
        msg_type: "interactive",
        content: buildCardKitPayload(cardId)
      }
    });
  };

  const patchInteractiveCard = async (card) => {
    if (!cardState.messageId) {
      return;
    }

    checked(await client.im.v1.message.patch({
      path: {
        message_id: cardState.messageId
      },
      data: {
        content: encodeInteractiveCard(card)
      }
    }));
  };

  const createCardEntity = async (card) => {
    const response = await client.cardkit.v1.card.create({
      data: {
        type: "card_json",
        data: encodeInteractiveCard(card)
      }
    });

    if (response?.code && response.code !== 0) {
      const error = new Error(`cardkit create failed: ${response.msg || response.code}`);
      error.code = response.code;
      throw error;
    }

    return response?.data?.card_id || response?.card_id || "";
  };

  const streamCardContent = async (content) => {
    cardState.sequence += 1;
    const response = await client.cardkit.v1.cardElement.content({
      path: {
        card_id: cardState.cardId,
        element_id: STREAMING_CARD_ELEMENT_ID
      },
      data: {
        content,
        sequence: cardState.sequence
      }
    });

    if (response?.code && response.code !== 0) {
      const error = new Error(`cardkit content failed: ${response.msg || response.code}`);
      error.code = response.code;
      throw error;
    }
  };

  const setCardStreamingMode = async (streamingMode) => {
    cardState.sequence += 1;
    const response = await client.cardkit.v1.card.settings({
      path: {
        card_id: cardState.cardId
      },
      data: {
        settings: JSON.stringify({
          streaming_mode: streamingMode
        }),
        sequence: cardState.sequence
      }
    });

    if (response?.code && response.code !== 0) {
      const error = new Error(`cardkit settings failed: ${response.msg || response.code}`);
      error.code = response.code;
      throw error;
    }
  };

  const updateCardKitCard = async (card) => {
    cardState.sequence += 1;
    const response = await client.cardkit.v1.card.update({
      path: {
        card_id: cardState.cardId
      },
      data: {
        card: {
          type: "card_json",
          data: encodeInteractiveCard(card)
        },
        sequence: cardState.sequence
      }
    });

    if (response?.code && response.code !== 0) {
      const error = new Error(`cardkit update failed: ${response.msg || response.code}`);
      error.code = response.code;
      throw error;
    }
  };

  const ensureCardReady = async () => {
    if (cardState.messageId || cardState.mode === "none") {
      return;
    }

    if (createMessagePromise) {
      await createMessagePromise;
      return;
    }

    createMessagePromise = (async () => {
      const initialCard = buildInitialStreamingCard(progressLines.at(-1));

      if (config.feishu.streamingCardEnabled) {
        try {
          const cardId = await bounded(createCardEntity(initialCard));
          if (!cardId) throw new Error("No card ID");
          const response = checked(await bounded(replyCardByCardId(cardId)));
          if (!response?.data?.message_id) throw new Error("No card message ID");
          cardState.mode = "cardkit";
          cardState.cardId = cardId;
          cardState.messageId = response?.data?.message_id || "";
          cardState.sequence = 1;
          flush.setReady(Boolean(cardState.messageId));
          return;
        } catch (error) {
          warn("CardKit streaming setup failed, falling back to interactive patch cards", error);
        }
      }

      try {
        const response = checked(await bounded(replyInteractiveCard(initialCard)));
        if (!response?.data?.message_id) throw new Error("No card message ID");
        cardState.mode = "patch";
        cardState.messageId = response.data.message_id;
        cardState.sequence = 0;
        flush.setReady(true);
      } catch (error) {
        cardState.mode = "none";
        warn("Progress card unavailable; continuing with messages",error);
      }
    })();

    try {
      await createMessagePromise;
    } finally {
      createMessagePromise = null;
    }
  };

  const performFlush = async () => {
    if (!cardState.messageId || finalized) {
      return;
    }

    const content = buildStreamingCardContent(buildReporterState(), {
      maxChars: config.feishu.cardContentMaxChars
    });

    if (cardState.mode === "cardkit" && cardState.cardId) {
      try {
        await bounded(streamCardContent(content));
        return;
      } catch (error) {
        if (isRateLimitError(error)) {
          return;
        }

        warn("CardKit streaming update failed, switching to patch mode", error);
        cardState.mode = "patch";
      }
    }

    try {
      await bounded(patchInteractiveCard({
        schema: "2.0",
        config: {
          wide_screen_mode: true,
          update_multi: true,
          summary: {
            content: statusText
          }
        },
        body: {
          elements: [
            {
              tag: "markdown",
              content
            }
          ]
        }
      }));
    } catch (error) {
      if (!isRateLimitError(error)) {
        warn("Interactive patch update failed", error);
      }
    }
  };

  const flushSoon = () => {
    if (finalized) {
      return;
    }

    const throttleMs =
      cardState.mode === "cardkit" ? config.feishu.cardStreamUpdateMs : config.feishu.cardPatchUpdateMs;
    void flush.throttledUpdate(throttleMs);
  };

  const applyFinalCard = async (card) => {
    await ensureCardReady();
    if (!cardState.messageId) return false;

    if (cardState.mode === "cardkit" && cardState.cardId) {
      try {
        await bounded(setCardStreamingMode(false));
        await bounded(updateCardKitCard(card));
        return true;
      } catch (error) {
        warn("CardKit finalization failed, switching to patch mode", error);
        cardState.mode = "patch";
      }
    }

    try { await bounded(patchInteractiveCard(card)); return true; }
    catch (error) { warn("Final progress card unavailable",error); return false; }
  };

  const replyBody = async (type, content) => {
    const reply=checked(await bounded(client.im.v1.message.reply({path:{message_id:context.messageId}, data:{msg_type:type,content}})));
    if (!reply?.data?.message_id) throw new Error("飞书未确认消息送达");
  };
  const replyPlain = text => replyBody("text",JSON.stringify({text}));
  const replyMarkdownChunks = async (text, label) => {
    const chunks = buildMarkdownReplyChunks(text, config.feishu.maxReplyChars, label);
    for (const chunk of chunks) {
      try { await replyBody("post",encodePostMessage(chunk)); }
      catch (error) {
        // Only retry a definite platform rejection, never an ambiguous network
        // failure that might have delivered this exact answer already.
        if (!(Number(extractApiCode(error)) > 0) || isRateLimitError(error)) throw error;
        await replyPlain(chunk);
      }
    }
  };

  const finish = status => {
    finalized = true;
    statusText = status;
    clearInterval(heartbeat);
    flush.complete();
  };

  return {
    dispose() { finish("Completed"); },
    acknowledge(ahead, voice = false) {
      if (receipt) return receipt;
      statusText = ahead > 0 ? `Queued (${ahead} ahead)` : "Received";
      pushLine(ahead > 0 ? `已进入队列，前方还有 ${ahead} 个任务` : "指令已接收，正在准备任务");

      if (voice) pushLine("已收到语音，正在识别");
      receipt = queueOperation(async () => {
        const reaction = setReaction(config.feishu.reactionAck);
        await ensureCardReady();
        if (cardState.mode === "none") await replyPlain(voice ? "已收到语音，正在识别。" : "已收到，正在处理。");
        await reaction;
        if (finalized || heartbeatMs <= 0) return;
        heartbeat = setInterval(() => {
          if (finalized) return;
          if (cardState.mode !== "none") return flushSoon();
          // Plain replies cannot be edited. Send at most one reminder.
          clearInterval(heartbeat);
          void queueOperation(() => !finalized && replyPlain("仍在处理，完成后会自动回复。"))
            .catch(error => warn("Progress reminder failed",error));
        }, heartbeatMs);
        heartbeat.unref?.();
      });
      return receipt;
    },

    start(label = "已开始执行 Codex") {
      statusText = "Running";
      pushLine(label);
      flushSoon();
    },

    note(line) {
      pushLine(line);
      flushSoon();
    },

    onCodexEvent(event) {
      if (finalized || event?.item?.phase === "commentary") return;
      if (["item.started", "item.updated", "item.completed"].includes(event?.type) &&
          event.item?.type === "agent_message" && typeof event.item.text === "string") {
        answerItems.set(event.item.id || "answer", event.item.text);
      }
      const line = describeCodexEvent(event);
      if (line) {
        pushLine(line);
      }

      flushSoon();
    },

    onStderr(text) {
      void text;
    },

    async completeQuery(text, failed = false, deliver = replyPlain) {
      finish(failed ? "Failed" : "Completed");
      await queueOperation(async () => {
        await flush.waitForFlush();
        const card = failed ? buildFailureCard(buildReporterState(),text) : buildFinalCard(buildReporterState());
        const delivered = await applyFinalCard(card);
        // History can contain markup and attachment directives. It is data.
        if (!failed || !delivered) await bounded(deliver(text));
        await setReaction(failed ? config.feishu.reactionFailure : config.feishu.reactionSuccess);
      });
    },

    async completeSuccess(result) {
      finish("Completed");
      pushLine("结果已准备完成");

      const rawFinalReply = cleanCodexCliNoise(result.message) || result.message || "Done.";
      const { cleanedText, attachments: rawAttachments } = parseReplyAttachments(rawFinalReply);
      const finalReply =
        cleanedText || (rawAttachments.length ? "Prepared the requested attachment output." : "Done.");
      let outboundAttachments = [];
      let attachmentNote = "";

      if (rawAttachments.length) {
        if (!config.feishu.attachmentsEnabled) {
          attachmentNote =
            "The result included attachments, but attachment sending is disabled on this Feishu bridge.";
        } else {
          try {
            outboundAttachments = prepareReplyAttachments(rawAttachments, config);
          } catch (error) {
            attachmentNote = summarizeText(
              `Attachments could not be prepared: ${error instanceof Error ? error.message : String(error)}`,
              240
            );
          }
        }
      }

      const finalCard = buildFinalCard(buildReporterState());

      await queueOperation(async () => {
        await flush.waitForFlush();
        await setReaction(config.feishu.reactionSuccess);
        await applyFinalCard(finalCard);
        await replyMarkdownChunks(finalReply, "Reply");

        if (outboundAttachments.length) {
          try {
            await sendReplyAttachments({
              messageId: context.messageId,
              attachments: outboundAttachments,
              config,
              client
            });
          } catch (error) {
            attachmentNote = summarizeText(
              `Attachments could not be sent back to Feishu: ${
                error instanceof Error ? error.message : String(error)
              }`,
              240
            );
          }
        }

        if (attachmentNote) {
          await replyMarkdownChunks(attachmentNote, "Attachment note");
        }
      });
    },

    async completeFailure(text) {
      finish("Failed");
      pushLine("执行过程中出现错误");

      const failureCard = buildFailureCard(buildReporterState(), text, {
        previewChars: config.feishu.cardReplyPreviewChars
      });

      await queueOperation(async () => {
        await flush.waitForFlush();
        await setReaction(config.feishu.reactionFailure);
        if (!await applyFinalCard(failureCard)) await replyPlain("Codex 未完成这次请求。请在本机查看会话状态后重试。");
      });
    }
  };
}
