import {
  BinaryNode,
  generateMessageIDV2,
  generateWAMessageFromContent,
  isJidGroup,
  normalizeMessageContent,
  WAMessage,
  WASocket,
} from '@whiskeysockets/baileys';

export interface QuickReplyButtonInput {
  id: string;
  text: string;
}

export interface NativeFlowButtonInput {
  name: string;
  buttonParamsJson: string;
}

export type InteractiveButtonInput = QuickReplyButtonInput | NativeFlowButtonInput;

export interface InteractiveButtonsPayload {
  title?: string;
  subtitle?: string;
  text: string;
  footer?: string;
  buttons: InteractiveButtonInput[];
}

export interface SendInteractiveOptions {
  onMessagePrepared?: (messageId: string) => void;
  additionalNodes?: BinaryNode[];
}

export interface ExtractedIncomingInput {
  text: string;
  displayText?: string;
  isInteractiveClick: boolean;
}

const SPECIAL_NATIVE_FLOWS = new Set([
  'mpm',
  'cta_catalog',
  'send_location',
  'call_permission_request',
  'wa_payment_transaction_details',
  'automated_greeting_message_view_catalog',
]);

/**
 * Converts simplified quick-reply button descriptors into nativeFlowMessage format.
 */
export function buildNativeFlowButtons(
  buttons: InteractiveButtonInput[],
): NativeFlowButtonInput[] {
  return buttons.map((btn, idx) => {
    if ('name' in btn && 'buttonParamsJson' in btn) {
      return btn;
    }
    return {
      name: 'quick_reply',
      buttonParamsJson: JSON.stringify({
        display_text: btn.text || `Option ${idx + 1}`,
        id: btn.id || `quick_${idx + 1}`,
      }),
    };
  });
}

function getButtonType(message: any): 'list' | 'buttons' | 'native_flow' | null {
  if (!message) return null;
  if (message.listMessage) return 'list';
  if (message.buttonsMessage) return 'buttons';
  if (message.interactiveMessage?.nativeFlowMessage) return 'native_flow';
  return null;
}

/**
 * Builds the WhatsApp binary node wrapper required by BaileysHelper
 * so interactive native_flow buttons render in private and group chats.
 */
function getButtonArgs(message: any): BinaryNode {
  const nativeFlow = message?.interactiveMessage?.nativeFlowMessage;
  const firstButtonName: string = nativeFlow?.buttons?.[0]?.name || '';

  if (
    nativeFlow &&
    (firstButtonName === 'review_and_pay' || firstButtonName === 'payment_info')
  ) {
    return {
      tag: 'biz',
      attrs: {
        native_flow_name:
          firstButtonName === 'review_and_pay' ? 'order_details' : firstButtonName,
      },
    };
  }

  if (nativeFlow && SPECIAL_NATIVE_FLOWS.has(firstButtonName)) {
    return {
      tag: 'biz',
      attrs: {},
      content: [
        {
          tag: 'interactive',
          attrs: { type: 'native_flow', v: '1' },
          content: [
            {
              tag: 'native_flow',
              attrs: { v: '2', name: firstButtonName },
            },
          ],
        },
      ],
    };
  }

  if (nativeFlow || message?.buttonsMessage) {
    return {
      tag: 'biz',
      attrs: {},
      content: [
        {
          tag: 'interactive',
          attrs: { type: 'native_flow', v: '1' },
          content: [
            {
              tag: 'native_flow',
              attrs: { v: '9', name: 'mixed' },
            },
          ],
        },
      ],
    };
  }

  if (message?.listMessage) {
    return {
      tag: 'biz',
      attrs: {},
      content: [
        {
          tag: 'list',
          attrs: { v: '2', type: 'product_list' },
        },
      ],
    };
  }

  return { tag: 'biz', attrs: {} };
}

/**
 * Sends WhatsApp interactive native_flow buttons via generateWAMessageFromContent + relayMessage
 * with injected biz/interactive binary nodes (adapted from sb3awis/BaileysHelper).
 */
export async function sendInteractiveButtons(
  sock: WASocket,
  jid: string,
  data: InteractiveButtonsPayload,
  options: SendInteractiveOptions = {},
): Promise<WAMessage> {
  if (!sock) {
    throw new Error('WhatsApp socket is not initialized.');
  }

  const nativeButtons = buildNativeFlowButtons(data.buttons);
  const interactiveMessage: Record<string, any> = {
    nativeFlowMessage: {
      buttons: nativeButtons,
    },
    body: { text: data.text },
  };

  if (data.title || data.subtitle) {
    interactiveMessage.header = {
      title: data.title || data.subtitle || '',
      hasMediaAttachment: false,
    };
  }

  if (data.footer) {
    interactiveMessage.footer = { text: data.footer };
  }

  const userJid = sock.authState?.creds?.me?.id || sock.user?.id;
  const messageId = generateMessageIDV2(userJid);

  // Register ID before relaying so incoming echo events never trigger a loop
  options.onMessagePrepared?.(messageId);

  const fullMsg = generateWAMessageFromContent(
    jid,
    { interactiveMessage } as any,
    {
      userJid,
      messageId,
      timestamp: new Date(),
    },
  );

  const normalizedContent = normalizeMessageContent(fullMsg.message);
  const buttonType = getButtonType(normalizedContent);
  const additionalNodes: BinaryNode[] = [...(options.additionalNodes || [])];

  if (buttonType) {
    additionalNodes.push(getButtonArgs(normalizedContent));
    // Private 1:1 chats require the bot node; group chats (@g.us) only use the biz node
    if (!isJidGroup(jid)) {
      additionalNodes.push({ tag: 'bot', attrs: { biz_bot: '1' } });
    }
  }

  await sock.relayMessage(jid, fullMsg.message!, {
    messageId: fullMsg.key.id!,
    additionalNodes,
  });

  return fullMsg;
}

/**
 * Extracts either an interactive button/list click ID or plain message text
 * from an incoming Baileys WAMessage.message object.
 */
export function extractInteractiveOrTextInput(
  rawMessage: any,
): ExtractedIncomingInput {
  if (!rawMessage) {
    return { text: '', isInteractiveClick: false };
  }

  const msg =
    rawMessage.ephemeralMessage?.message ||
    rawMessage.viewOnceMessage?.message ||
    rawMessage.viewOnceMessageV2?.message ||
    rawMessage.documentWithCaptionMessage?.message ||
    rawMessage;

  // 1. Native Flow interactive button click (quick_reply / single_select)
  const nativeResponse = msg?.interactiveResponseMessage?.nativeFlowResponseMessage;
  if (nativeResponse) {
    let clickedId = '';
    if (nativeResponse.paramsJson) {
      try {
        const parsed = JSON.parse(nativeResponse.paramsJson);
        clickedId = String(parsed.id || parsed.selectedId || '').trim();
      } catch {
        // Ignore malformed paramsJson and fall back to body text
      }
    }
    const bodyText = (msg.interactiveResponseMessage?.body?.text || '').trim();
    return {
      text: clickedId || bodyText,
      displayText: bodyText || clickedId,
      isInteractiveClick: true,
    };
  }

  // 2. Legacy buttonsResponseMessage
  if (msg?.buttonsResponseMessage) {
    const id = (msg.buttonsResponseMessage.selectedButtonId || '').trim();
    const displayText = (msg.buttonsResponseMessage.selectedDisplayText || '').trim();
    return {
      text: id || displayText,
      displayText: displayText || id,
      isInteractiveClick: true,
    };
  }

  // 3. Template button reply
  if (msg?.templateButtonReplyMessage) {
    const id = (msg.templateButtonReplyMessage.selectedId || '').trim();
    const displayText = (msg.templateButtonReplyMessage.selectedDisplayText || '').trim();
    return {
      text: id || displayText,
      displayText: displayText || id,
      isInteractiveClick: true,
    };
  }

  // 4. List response message
  if (msg?.listResponseMessage) {
    const id = (msg.listResponseMessage.singleSelectReply?.selectedRowId || '').trim();
    const title = (msg.listResponseMessage.title || '').trim();
    return {
      text: id || title,
      displayText: title || id,
      isInteractiveClick: true,
    };
  }

  // 5. Standard text message
  const plainText = (
    msg?.conversation ||
    msg?.extendedTextMessage?.text ||
    ''
  ).trim();

  return {
    text: plainText,
    isInteractiveClick: false,
  };
}
