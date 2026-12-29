export const HOSTED_MCP_URL = 'https://mcp.snxwboard.app/mcp';
export const INSTALL_LOGIN_COMMAND =
  'curl -fsSL https://snxwboard.app/install.sh | sh && "$HOME/.local/bin/snxw" login';
export const START_SYNC_COMMAND = '"$HOME/.local/bin/snxw" up';
export const QUICK_START_COMMAND = `${INSTALL_LOGIN_COMMAND}\n${START_SYNC_COMMAND}`;
