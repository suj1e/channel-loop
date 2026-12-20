export const FEISHU_DEFAULT_SELECTORS: Record<string, string> = {
  feedCard: ".a11y_feed_card_item",
  feedCardTitle: "._2b17aec6",
  chatName: ".chatWindow_chatName",
  editor: '.zone-container[contenteditable="true"]',
  placeholder: ".editor__custom--placeholder-content",
  sendButton: '[class*="send__button"]',
  messageWrapper: ".messageItem-wrapper[data-id]",
  messageItem: ".js-message-item.message-item",
  messageContent: ".message-content",
  senderName: ".message-info-name",
  timestamp: ".message-timestamp",
  loginForm: '.switch-login-mode-box, input[type="tel"]',
  fileInput: 'input[type="file"]',
  attachButton: "",
  imageMenuItem: "",
  uploadConfirmButton: "",
};

export function mergeSelectors(overrides?: Record<string, string>): Record<string, string> {
  return { ...FEISHU_DEFAULT_SELECTORS, ...(overrides ?? {}) };
}

export const FEISHU_LOGIN_URL_PATTERNS = ["accounts.feishu.cn"];
