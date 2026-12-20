# Disclaimer / 风险提示

channel-loop drives a **real browser logged in as your own account** over the Chrome DevTools Protocol (CDP). It is not an official integration of Feishu/Lark or Discord.

- **Account & platform terms**: You are responsible for how you use your account. Automating a web UI may be subject to the platform's terms of service and your organization's policies. Use a dedicated account and a low message rate where appropriate.
- **Discord (planned v0.2 browser adapter)**: Automating a Discord user account in the browser is equivalent to a self-bot and can violate Discord's Terms of Service and lead to account suspension. The project does not provide a bot-token/gateway alternative; using the Discord browser adapter is at your own risk. The maintainers document this fact and do not endorse abuse or spam.
- **Feishu/Lark**: The default v0.1 adapter performs normal web-session operations (read conversations, send messages you explicitly request). Avoid bulk messaging or scraping other people's data; respect tenant rules.
- **Credentials**: `chrome-profile/`, `state/`, `logs/`, `media/` contain login cookies, chat text and screenshots. Keep them private; they are git-ignored by default.
- **No warranty**: Software provided under the MIT License, without warranty of any kind.
