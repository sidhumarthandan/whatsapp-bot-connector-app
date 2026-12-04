import { Injectable, OnModuleInit, Logger, Inject, forwardRef } from '@nestjs/common';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  useMultiFileAuthState,
  WAMessage,
  WASocket,
} from '@whiskeysockets/baileys';
import * as qrcode from 'qrcode-terminal';
import * as QRCodeImage from 'qrcode';
import pino from 'pino';
import { Boom } from '@hapi/boom';
import * as path from 'path';
import * as fs from 'fs';
import { ConfigService } from '@nestjs/config';
import { WhatsappService } from './whatsapp.service';
import { GroupsService } from '../groups/groups.service';
import { extractInteractiveOrTextInput } from './baileys-buttons.helper';
import {
  extractPollUpdateMessage,
  resolvePollVoteSelection,
} from './baileys-poll.helper';

interface BotMenuOption {
  id: string;
  menuId: string;
  label: string;
  keywords: string[];
  replyTitle: string;
  responseData: Record<string, any>;
}

interface BotMenuConfig {
  title: string;
  greeting: string;
  footer: string;
  options: BotMenuOption[];
}

@Injectable()
export class BaileysService implements OnModuleInit {
  private readonly logger = new Logger('WhatsApp-Web-Bot');
  public sock: WASocket | null = null;
  public isConnected = false;
  public latestQr: string | null = null;
  public qrDataUrl: string | null = null;

  // Track messages sent by bot to prevent any loop
  private readonly botSentMessageIds = new Set<string>();

  // Cache group metadata to avoid repeated network roundtrips
  private readonly groupMetaCache = new Map<string, any>();

  // Map LID and JID to real contacts and profile names
  private readonly contactsMap = new Map<string, any>();

  // Track active menu sessions per group (groupId -> timestamp of last menu sent)
  // Ensures user cannot trigger 1, 2, 3 without bot menu having been sent first
  private readonly activeGroupMenus = new Map<string, number>();
  private readonly MENU_SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes TTL

  // Store sent WhatsApp Poll messages so incoming pollUpdateMessage votes can be decrypted
  private readonly sentPollsMap = new Map<string, WAMessage>();

  constructor(
    private readonly configService: ConfigService,
    @Inject(forwardRef(() => WhatsappService))
    private readonly whatsappService: WhatsappService,
    private readonly groupsService: GroupsService,
  ) {}

  async onModuleInit() {
    // Start Baileys connection on application startup
    this.connectToWhatsApp().catch((err) => {
      this.logger.error(`Failed to initialize WhatsApp Web socket: ${err.message}`);
    });
  }

  async connectToWhatsApp() {
    const authPath = path.join(process.cwd(), 'auth_info_baileys');
    const { state, saveCreds } = await useMultiFileAuthState(authPath);

    // Fetch live WhatsApp Web client version to prevent 405 Connection Failure from stale hardcoded version
    let waVersion: [number, number, number] | undefined;
    try {
      const waWeb = await fetchLatestWaWebVersion();
      if (waWeb.isLatest) {
        waVersion = waWeb.version;
      } else {
        const baileysLatest = await fetchLatestBaileysVersion();
        waVersion = baileysLatest.version;
      }
      this.logger.log(`Connecting using WhatsApp Web version: ${waVersion.join('.')}`);
    } catch (err) {
      this.logger.warn(`Could not fetch latest WhatsApp Web version, using default: ${err.message}`);
    }

    this.sock = makeWASocket({
      ...(waVersion ? { version: waVersion } : {}),
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false, // We use custom qrcode-terminal for clear rendering
      getMessage: async (key) => {
        if (key?.id && this.sentPollsMap.has(key.id)) {
          return this.sentPollsMap.get(key.id)?.message ?? undefined;
        }
        return undefined;
      },
    });

    this.sock.ev.on('creds.update', saveCreds);

    this.sock.ev.on('contacts.upsert', (contacts) => {
      for (const c of contacts) {
        if (c.id) this.contactsMap.set(c.id, c);
        if (c.lid) this.contactsMap.set(c.lid, c);
      }
    });

    this.sock.ev.on('contacts.update', (updates) => {
      for (const update of updates) {
        const existing = this.contactsMap.get(update.id!) || {};
        this.contactsMap.set(update.id!, { ...existing, ...update });
      }
    });

    // Real-time Group Name / Subject updates from WhatsApp
    this.sock.ev.on('groups.update', async (updates) => {
      for (const update of updates) {
        if (!update.id) continue;
        const existing = this.groupMetaCache.get(update.id) || {};
        this.groupMetaCache.set(update.id, { ...existing, ...update });
        this.logger.log(`Live Group Name Updated: ${update.id} -> "${update.subject || 'Updated'}"`);
      }
    });

    // Real-time Group Member join / leave updates
    this.sock.ev.on('group-participants.update', async ({ id, participants, action }) => {
      if (id && this.sock) {
        try {
          const fresh = await this.sock.groupMetadata(id);
          if (fresh) this.groupMetaCache.set(id, fresh);
        } catch (e) {}
      }
    });

    this.sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.latestQr = qr;
        try {
          this.qrDataUrl = await QRCodeImage.toDataURL(qr, { scale: 8, margin: 2 });
        } catch (err) {
          this.logger.error(`Failed to generate QR data URL: ${err.message}`);
        }

        console.log('\n=============================================================');
        console.log('📲 WHATSAPP QR CODE READY FOR SCANNING:');
        console.log('👉 If terminal QR is distorted, OPEN IN BROWSER TO SCAN EASILY:');
        console.log('👉 http://localhost:3000/qr');
        console.log('=============================================================\n');
        qrcode.generate(qr, { small: true });
        console.log('\n=============================================================\n');
      }

      if (connection === 'close') {
        this.isConnected = false;
        this.latestQr = null;
        this.qrDataUrl = null;
        const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;

        this.logger.warn(
          `WhatsApp Web connection closed (Status: ${statusCode}). Logged out: ${isLoggedOut}`,
        );

        if (isLoggedOut) {
          this.logger.log('User logged out from WhatsApp. Auto-clearing session and generating fresh QR code...');
          try {
            fs.rmSync(authPath, { recursive: true, force: true });
          } catch (e) {}
          setTimeout(() => this.connectToWhatsApp(), 1500);
        } else {
          // Reconnect after network drop or temporary disconnect
          setTimeout(() => this.connectToWhatsApp(), 3000);
        }
      } else if (connection === 'open') {
        this.isConnected = true;
        this.logger.log('🎉 WHATSAPP BOT CONNECTED SUCCESSFULLY VIA WHATSAPP WEB!');
        this.logger.log('🤖 Ready to listen to queries in your WhatsApp Groups!');

        // Preload and cache all participating groups immediately on connection
        try {
          const participating = await this.sock.groupFetchAllParticipating();
          for (const [jid, meta] of Object.entries(participating)) {
            this.groupMetaCache.set(jid, meta);
          }
          this.logger.log(`Synced ${this.groupMetaCache.size} WhatsApp groups into memory cache.`);
          console.log('\n=============================================================');
          console.log('📋 [DETECTED WHATSAPP GROUPS & PERMANENT IDs]:');
          for (const [jid, meta] of Object.entries(participating)) {
            console.log(`👉 Group Name: "${meta.subject}"  --->  ID: ${jid}`);
          }
          console.log('=============================================================\n');
        } catch (err) {
          this.logger.warn(`Could not preload groups: ${err.message}`);
        }
      }
    });

    // Listen to incoming real WhatsApp messages
    this.sock.ev.on('messages.upsert', async ({ messages, type }) => {
      for (const msg of messages) {
        if (!msg.message) continue;

        const messageId = msg.key.id || '';

        // 1. Ignore messages that the BOT ITSELF sent programmatically (prevents loops)
        if (this.botSentMessageIds.has(messageId)) {
          continue;
        }

        const remoteJid = msg.key.remoteJid || '';
        const isGroup = remoteJid.endsWith('@g.us');

        // STRICT PRIVACY: Ignore all 1-on-1 / personal chats immediately and silently
        if (!isGroup) {
          continue;
        }

        // Check for Poll vote OR plain text / interactive click
        const pollUpdate = extractPollUpdateMessage(msg.message);
        const extracted = pollUpdate
          ? { text: '', isInteractiveClick: true, displayText: '' }
          : extractInteractiveOrTextInput(msg.message);
        let messageText = extracted.text;

        if (!pollUpdate && !messageText) {
          continue;
        }

        // 1. Fetch Live Group Metadata (from in-memory cache or WhatsApp server)
        let groupMeta: any = this.groupMetaCache.get(remoteJid);
        if (!groupMeta && this.sock) {
          try {
            groupMeta = await this.sock.groupMetadata(remoteJid);
            if (groupMeta) this.groupMetaCache.set(remoteJid, groupMeta);
          } catch (err) {
            try {
              const allGroups = await this.sock.groupFetchAllParticipating();
              for (const [gJid, gMeta] of Object.entries(allGroups)) {
                this.groupMetaCache.set(gJid, gMeta);
              }
              groupMeta = this.groupMetaCache.get(remoteJid);
            } catch (e) {}
          }
        }

        let groupName = groupMeta?.subject || 'WhatsApp Group';

        // 2. STRICT PRIVACY FILTER: Only process groups configured in ALLOWED_GROUPS (.env)
        // If not in allowed list, SILENTLY DROP WITH ZERO LOGS (no console output, no trace!)
        const rawAllowedGroups = this.configService.get<string>('ALLOWED_GROUPS');
        if (rawAllowedGroups && rawAllowedGroups.trim().length > 0) {
          const allowedList = rawAllowedGroups
            .split(',')
            .map((g) => g.trim().toLowerCase())
            .filter((g) => g.length > 0);

          const groupSubjectLower = groupName.toLowerCase();
          const remoteJidLower = remoteJid.toLowerCase();

          const isAllowed = allowedList.some(
            (allowed) =>
              groupSubjectLower === allowed ||
              groupSubjectLower.includes(allowed) ||
              allowed.includes(groupSubjectLower) ||
              remoteJidLower === allowed,
          );

          if (!isAllowed) {
            // SILENT SKIP: Never log or inspect non-whitelisted groups!
            continue;
          }
        }

        // Only log for ALLOWED groups to give clear visibility
        if (pollUpdate) {
          console.log(`🗳️ [ALLOWED GROUP POLL VOTE] Chat: "${groupName}"`);
        } else {
          console.log(`📩 [ALLOWED GROUP MSG] Chat: "${groupName}" | Text: "${messageText}"`);
        }

        // Initial sender JID
        let senderJid = msg.key.participant;
        if (!senderJid) {
          if (msg.key.fromMe && this.sock?.user?.id) {
            senderJid = this.sock.user.id;
          } else {
            senderJid = remoteJid;
          }
        }

        const normalizedText = messageText.toLowerCase();

        // 3. Extract Group Details
        let groupBio = groupMeta?.desc?.toString() || 'No description';
        let totalParticipants = groupMeta?.participants?.length || 1;
        const groupCreatedDate = groupMeta?.creation
          ? new Date(groupMeta.creation * 1000).toLocaleString()
          : 'Unknown';
        const groupOwner = groupMeta?.owner
          ? (groupMeta.owner.startsWith('+') ? groupMeta.owner : '+' + groupMeta.owner.split(':')[0].split('@')[0])
          : 'Unknown';

        let membersSummary = (groupMeta?.participants || []).map((p: any) => {
          // Resolve real mobile number (resolves LIDs to phone numbers)
          let rawPhone = p.phoneNumber || '';
          if (!rawPhone && p.id && p.id.endsWith('@s.whatsapp.net')) {
            rawPhone = p.id;
          }
          if (!rawPhone && p.jid && p.jid.endsWith('@s.whatsapp.net')) {
            rawPhone = p.jid;
          }
          if (!rawPhone && p.id && this.contactsMap.has(p.id)) {
            rawPhone = this.contactsMap.get(p.id).phoneNumber || '';
          }
          const cleanPhone = rawPhone
            ? (rawPhone.startsWith('+') ? rawPhone : '+' + rawPhone.split(':')[0].split('@')[0])
            : '+' + p.id.split('@')[0];

          // Resolve Profile Name
          const contactInfo = this.contactsMap.get(p.id) || this.contactsMap.get(p.lid || '') || {};
          const profileName = p.notify || p.name || contactInfo.notify || contactInfo.name || 'WhatsApp Member';

          return {
            name: profileName,
            phone: cleanPhone,
            role: p.admin === 'superadmin' ? 'Super Admin' : p.admin === 'admin' ? 'Admin' : 'Member',
          };
        });

        // 4. Resolve Sender's Real Phone Number and Profile Name
        let rawSenderPhone = '';
        let senderProfileName = msg.pushName || '';

        if (groupMeta && groupMeta.participants) {
          const participantRecord = groupMeta.participants.find(
            (p: any) => p.id === senderJid || p.lid === senderJid,
          );
          if (participantRecord) {
            rawSenderPhone = participantRecord.phoneNumber || (participantRecord.id?.endsWith('@s.whatsapp.net') ? participantRecord.id : '');
            if (!senderProfileName) {
              senderProfileName = participantRecord.notify || participantRecord.name || '';
            }
          }
        }

        if (!rawSenderPhone) {
          const contact = this.contactsMap.get(senderJid);
          if (contact) {
            rawSenderPhone = contact.phoneNumber || (contact.id?.endsWith('@s.whatsapp.net') ? contact.id : '');
            if (!senderProfileName) senderProfileName = contact.notify || contact.name || '';
          }
        }

        if (!rawSenderPhone) {
          rawSenderPhone = senderJid;
        }

        const userPhone = rawSenderPhone.startsWith('+')
          ? rawSenderPhone
          : '+' + rawSenderPhone.split(':')[0].split('@')[0];
        const pushName = senderProfileName || msg.pushName || 'WhatsApp User';

        const menuConfig = this.loadBotMenuConfig();

        // 2. Greeting / Menu request: send Approach 2 (WhatsApp Native Poll)
        const isMenuTrigger =
          !pollUpdate &&
          (normalizedText === 'hi' ||
            normalizedText === 'hello' ||
            normalizedText === 'hey' ||
            normalizedText === 'menu' ||
            normalizedText === 'start' ||
            normalizedText === '!menu' ||
            normalizedText.startsWith('hi') ||
            normalizedText.startsWith('hello') ||
            normalizedText.startsWith('menu') ||
            normalizedText.includes('menu'));

        if (isMenuTrigger) {
          console.log('\n====================================================');
          console.log('👋 USER REQUESTED MENU IN ALLOWED GROUP');
          console.log(`👥 Group Name  : ${groupName}`);
          console.log(`📌 Group ID    : ${remoteJid}`);
          console.log(`👤 User Phone  : ${userPhone}`);
          console.log(`💬 Message     : "${messageText}"`);
          console.log('====================================================');

          const fallbackLines = menuConfig.options.map((opt) => `*${opt.label}*`);
          const fallbackMenuPrompt =
            `${menuConfig.title}\n` +
            `${menuConfig.greeting}\n\n` +
            `${fallbackLines.join('\n')}\n\n` +
            `_${menuConfig.footer}_`;

          try {
            const sent = await this.sock.sendMessage(remoteJid, {
              poll: {
                name: `${menuConfig.title}\n${menuConfig.greeting}`,
                values: menuConfig.options.map((opt) => opt.label),
                selectableCount: 1,
              },
            });
            if (sent?.key?.id) {
              this.botSentMessageIds.add(sent.key.id);
              this.sentPollsMap.set(sent.key.id, sent);
              if (this.sentPollsMap.size > 200) {
                const oldestKey = this.sentPollsMap.keys().next().value;
                if (oldestKey) this.sentPollsMap.delete(oldestKey);
              }
            }
            this.activeGroupMenus.set(remoteJid, Date.now());
            console.log(`✅ [BOT SENT NATIVE POLL] Posted ${menuConfig.options.length}-option poll into "${groupName}".`);
          } catch (err) {
            this.logger.warn(
              `Native poll failed (${err.message}); falling back to plain text menu.`,
            );
            try {
              const sent = await this.sock.sendMessage(remoteJid, { text: fallbackMenuPrompt });
              if (sent?.key?.id) this.botSentMessageIds.add(sent.key.id);
              this.activeGroupMenus.set(remoteJid, Date.now());
              console.log(`✅ [BOT SENT TEXT MENU] Posted fallback menu into "${groupName}".`);
            } catch (fallbackErr) {
              console.error(`❌ [BOT MENU SEND FAILED]:`, fallbackErr);
              this.logger.error(`Failed to send menu: ${fallbackErr.message}`);
            }
          }
          continue;
        }

        // 3. Resolve option from either WhatsApp Poll vote OR typed number/keyword
        let matchedOption: BotMenuOption | null = null;

        if (pollUpdate) {
          const pollCreationId = pollUpdate.pollCreationMessageKey?.id || '';
          const pollCreationMsg = this.sentPollsMap.get(pollCreationId);
          if (!pollCreationMsg) {
            // Ignore votes on polls not created by this bot session
            continue;
          }

          const voteResult = resolvePollVoteSelection({
            pollUpdate,
            pollCreationMsg,
            incomingKey: msg.key,
            meId: this.sock?.user?.id || this.sock?.authState?.creds?.me?.id,
            meLid: (this.sock?.user as any)?.lid || this.sock?.authState?.creds?.me?.lid,
            options: menuConfig.options,
          });

          if (voteResult.error) {
            this.logger.warn(`Failed to decrypt poll vote in "${groupName}": ${voteResult.error}`);
            continue;
          }
          if (voteResult.isUnvote || !voteResult.matchedOption) {
            continue;
          }

          matchedOption = voteResult.matchedOption;
          messageText = matchedOption.label;
        } else {
          matchedOption = this.findMatchingMenuOption(normalizedText, menuConfig.options);
          if (!matchedOption) {
            continue;
          }

          // STATEFUL CHECK for typed text: require active menu within last 5 minutes
          const lastMenuTimestamp = this.activeGroupMenus.get(remoteJid);
          const isMenuSessionActive =
            lastMenuTimestamp && Date.now() - lastMenuTimestamp <= this.MENU_SESSION_TTL_MS;

          if (!isMenuSessionActive) {
            console.log(`⚠️ Option "${messageText}" ignored because menu was not requested first in "${groupName}".`);
            continue;
          }

          this.activeGroupMenus.delete(remoteJid);
        }

        const selectedMenu = matchedOption.menuId;
        const optionNumber = matchedOption.label;

        // Live Metadata Refresh from WhatsApp server:
        // Ensures newly changed group names, bios, or member additions are 100% current!
        if (this.sock) {
          try {
            const freshMeta = await this.sock.groupMetadata(remoteJid);
            if (freshMeta) {
              groupMeta = freshMeta;
              this.groupMetaCache.set(remoteJid, freshMeta);
              groupName = freshMeta.subject || groupName;
              groupBio = freshMeta.desc?.toString() || groupBio;
              totalParticipants = freshMeta.participants?.length || totalParticipants;
              membersSummary = (freshMeta.participants || []).map((p: any) => {
                let rawPhone = p.phoneNumber || '';
                if (!rawPhone && p.id && p.id.endsWith('@s.whatsapp.net')) rawPhone = p.id;
                if (!rawPhone && p.jid && p.jid.endsWith('@s.whatsapp.net')) rawPhone = p.jid;
                if (!rawPhone && p.id && this.contactsMap.has(p.id)) {
                  rawPhone = this.contactsMap.get(p.id).phoneNumber || '';
                }
                const cleanPhone = rawPhone
                  ? (rawPhone.startsWith('+') ? rawPhone : '+' + rawPhone.split(':')[0].split('@')[0])
                  : '+' + p.id.split('@')[0];

                const contactInfo = this.contactsMap.get(p.id) || this.contactsMap.get(p.lid || '') || {};
                const profileName = p.notify || p.name || contactInfo.notify || contactInfo.name || 'WhatsApp Member';

                return {
                  name: profileName,
                  phone: cleanPhone,
                  role: p.admin === 'superadmin' ? 'Super Admin' : p.admin === 'admin' ? 'Admin' : 'Member',
                };
              });
            }
          } catch (e) {}
        }

        console.log('\n====================================================');
        console.log('📢 USER SELECTED OPTION IN WHATSAPP GROUP!');
        console.log(`👥 Group Name   : ${groupName}`);
        console.log(`📌 Group ID     : ${remoteJid}`);
        console.log(`👤 User Phone   : ${userPhone}`);
        console.log(
          pollUpdate
            ? `🗳️ Poll Vote    : "${optionNumber}"`
            : extracted.isInteractiveClick
              ? `🔘 Button Tap   : "${extracted.displayText || messageText}" (id: "${messageText}")`
              : `🔢 User Typed   : "${messageText}"`,
        );
        console.log(`📄 Option Chosen: ${optionNumber}`);
        console.log('====================================================');

        // Maintain in-memory dummy group, participant, and interaction history
        await this.groupsService.upsertGroup(remoteJid, groupName);
        await this.groupsService.upsertParticipant(remoteJid, userPhone);
        await this.groupsService.recordMenuInteraction(
          remoteJid,
          userPhone,
          selectedMenu,
          messageId,
        );

        // Clean Output Data with full Group, Participant, and JSON option details
        const interactionData = {
          groupDetails: {
            groupName,
            groupId: remoteJid,
            groupBio,
            createdAt: groupCreatedDate,
            createdBy: groupOwner,
            totalParticipants,
            membersList: membersSummary,
          },
          userDetails: {
            name: pushName,
            phone: userPhone,
          },
          selectedOption: optionNumber,
          optionResponse: matchedOption.responseData,
          timestamp: new Date().toISOString(),
        };

        console.log(`\n📊 [CONSOLE DATA] Complete Real-time Interaction:`);
        console.log(JSON.stringify(interactionData, null, 2));

        // Send only the main option answer to WhatsApp Group (keep metadata in terminal/Make)
        const replyText = this.formatOptionResponse(matchedOption);

        // Send confirmation back into WhatsApp group
        try {
          const sent = await this.sock.sendMessage(remoteJid, { text: replyText });
          if (sent?.key?.id) this.botSentMessageIds.add(sent.key.id);
          console.log(`✅ [BOT CONFIRMED] Sent confirmation into "${groupName}"`);
        } catch (err) {
          this.logger.error(`Failed to send message: ${err.message}`);
        }

        // Forward clean event to Make.com Webhook
        await this.whatsappService.notifyMakeWebhook({
          event: 'GROUP_OPTION_SELECTED',
          groupId: remoteJid,
          userId: userPhone,
          menuId: selectedMenu,
          option: optionNumber,
          messageId,
          timestamp: new Date().toISOString(),
          extra: interactionData,
        });
      }
    });
  }

  /**
   * Helper method to send messages to groups or users through Baileys
   */
  async sendTextMessage(toJid: string, text: string) {
    if (!this.sock || !this.isConnected) {
      throw new Error('WhatsApp Web client is not connected yet. Please scan the QR code first.');
    }
    const sent = await this.sock.sendMessage(toJid, { text });
    if (sent?.key?.id) {
      this.botSentMessageIds.add(sent.key.id);
    }
    return sent;
  }

  /**
   * Resolves a Group Name (e.g. "Group 1", "Group 2") or JID to its actual WhatsApp @g.us JID
   */
  async resolveGroupJid(nameOrJid: string): Promise<{ jid: string; subject: string } | null> {
    if (!this.sock || !this.isConnected) {
      return null;
    }

    const cleanInput = nameOrJid.trim();

    // 1. If it's already a full JID (e.g. 120363xxx@g.us)
    if (cleanInput.endsWith('@g.us')) {
      const cached = this.groupMetaCache.get(cleanInput);
      return { jid: cleanInput, subject: cached?.subject || cleanInput };
    }

    // 2. Search in cached group metadata
    for (const [jid, meta] of this.groupMetaCache.entries()) {
      const subject = (meta?.subject || '').toLowerCase().trim();
      const target = cleanInput.toLowerCase();
      if (subject === target || subject.includes(target) || target.includes(subject)) {
        return { jid, subject: meta?.subject || jid };
      }
    }

    // 3. Query all participating groups dynamically from WhatsApp
    try {
      const groups = await this.sock.groupFetchAllParticipating();
      for (const [jid, meta] of Object.entries(groups)) {
        this.groupMetaCache.set(jid, meta);
        const subject = (meta?.subject || '').toLowerCase().trim();
        const target = cleanInput.toLowerCase();
        if (subject === target || subject.includes(target) || target.includes(subject)) {
          return { jid, subject: meta?.subject || jid };
        }
      }
    } catch (err) {
      this.logger.warn(`Could not fetch participating groups from WhatsApp: ${err.message}`);
    }

    return null;
  }

  /**
   * Loads menu options dynamically from data/bot-menu.json
   */
  private loadBotMenuConfig(): BotMenuConfig {
    const menuFilePath = path.join(process.cwd(), 'data', 'bot-menu.json');
    try {
      const raw = fs.readFileSync(menuFilePath, 'utf8');
      const parsed = JSON.parse(raw) as BotMenuConfig;
      if (Array.isArray(parsed?.options) && parsed.options.length > 0) {
        return parsed;
      }
    } catch (err) {
      this.logger.warn(`Failed to read data/bot-menu.json (${err.message}); using built-in default menu.`);
    }

    return {
      title: '🛍️ Order Services Bot',
      greeting: 'Please choose one of the 3 options below:',
      footer: 'Tap a button or reply with 1, 2, or 3',
      options: [
        {
          id: '1',
          menuId: 'VIEW_ORDERS',
          label: '1. View Orders',
          keywords: ['1', '1.', 'view orders', 'orders'],
          replyTitle: '📦 Recent Orders Summary',
          responseData: { totalOrders: 3, status: 'ACTIVE' },
        },
        {
          id: '2',
          menuId: 'TRACK_DELIVERY',
          label: '2. Track Delivery',
          keywords: ['2', '2.', 'track delivery', 'track', 'delivery'],
          replyTitle: '🚚 Live Delivery Status',
          responseData: { trackingNumber: 'SG-EXP-884920', status: 'OUT_FOR_DELIVERY' },
        },
        {
          id: '3',
          menuId: 'VIEW_INVOICES',
          label: '3. View Invoices',
          keywords: ['3', '3.', 'view invoices', 'invoices', 'invoice'],
          replyTitle: '🧾 Billing & Invoice Summary',
          responseData: { invoiceNumber: 'INV-SG-2026-09', status: 'PARTIAL_PAID' },
        },
      ],
    };
  }

  private findMatchingMenuOption(
    normalizedText: string,
    options: BotMenuOption[],
  ): BotMenuOption | null {
    for (const opt of options) {
      const idLower = opt.id.toLowerCase();
      const labelLower = opt.label.toLowerCase();
      const keywords = (opt.keywords || []).map((k) => k.toLowerCase());

      if (
        normalizedText === idLower ||
        normalizedText === labelLower ||
        keywords.includes(normalizedText) ||
        normalizedText.startsWith(`${idLower} `) ||
        normalizedText.startsWith(`${idLower}.`)
      ) {
        return opt;
      }
    }
    return null;
  }

  private formatOptionResponse(option: BotMenuOption): string {
    const lines: string[] = [`*${option.replyTitle}*`];
    const data = option.responseData || {};

    for (const [key, value] of Object.entries(data)) {
      const label = key
        .replace(/([A-Z])/g, ' $1')
        .replace(/^./, (c) => c.toUpperCase())
        .trim();

      if (Array.isArray(value)) {
        lines.push(`• *${label}:*`);
        value.forEach((item, index) => {
          if (item && typeof item === 'object') {
            const summary = Object.values(item).join(' | ');
            lines.push(`  ${index + 1}. ${summary}`);
          } else {
            lines.push(`  ${index + 1}. ${String(item)}`);
          }
        });
      } else {
        lines.push(`• *${label}:* ${String(value)}`);
      }
    }

    return lines.join('\n');
  }

  /**
   * Reset session and generate fresh QR code immediately
   */
  async resetSession() {
    this.isConnected = false;
    this.latestQr = null;
    this.qrDataUrl = null;
    if (this.sock) {
      try {
        this.sock.end(undefined);
      } catch (e) {}
    }
    const authPath = path.join(process.cwd(), 'auth_info_baileys');
    try {
      fs.rmSync(authPath, { recursive: true, force: true });
    } catch (e) {}
    this.logger.log('WhatsApp session cleared. Re-generating fresh QR code...');
    await this.connectToWhatsApp();
  }
}
