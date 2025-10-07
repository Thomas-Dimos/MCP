import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { 
  LoggingMessageNotificationSchema, 
  ToolListChangedNotificationSchema,
  TextContentSchema,
  ElicitRequestSchema
} from "@modelcontextprotocol/sdk/types.js";

/**
 * MCP Client implementation for web interface
 * Handles all MCP protocol operations using the official MCP SDK
 * Uses StreamableHTTPClientTransport for communication
 */
export class MCPClient {
  constructor(serverUrl = "http://localhost:3101/mcp") {
    this.serverUrl = serverUrl;
    this.connected = false;
    this.tools = [];
    this.notifications = [];
    this.onNotification = null; // Callback for notifications
    this.onToolsUpdated = null; // Callback for tool updates
    this.onElicitationRequest = null; // Callback for elicitation requests: async (request) => { action, content }
    this.sessionId = undefined; // Optional session ID for transport
    // SDK properties
    this.client = null;
    this.transport = null;
  }

  // Connect to MCP server using official SDK
  async connect() {
    try {
      console.log('[MCP Client SDK] Connecting to:', this.serverUrl);
      
      // Create transport and client
      const url = new URL(this.serverUrl);
      this.transport = new StreamableHTTPClientTransport(url);
      this.client = new Client({
        name: "mcp-web-client",
        version: "1.0.0"
      }, {
        capabilities: {
          elicitation:{}
        }
      });

      // Set up notification handlers
      this.setupHandlers();

      // Connect to the server
      await this.client.connect(this.transport);
      this.sessionId = this.transport.sessionId;
      this.connected = true;
      
      console.log('[MCP Client SDK] Connected successfully');
      
      // List available tools
      await this.listTools();
      
      return { success: true, transport: 'SDK' };
      
    } catch (error) {
      console.error('[MCP Client SDK] Connection failed:', error);
      return { success: false, error: error.message };
    }
  }

  // Set up notification handlers for SDK client
  setupHandlers() {
    // Handle logging messages from the server
    this.client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => {
      console.log('[MCP Client SDK] Logging notification received:', notification);
      this.notifications.push(notification.params);
      
      if (this.onNotification) {
        this.onNotification(notification.params);
      }
    });

    // Handle tool list changes
    this.client.setNotificationHandler(ToolListChangedNotificationSchema, async (notification) => {
      console.log('[MCP Client SDK] Tool list changed notification received:', notification);
      await this.listTools(); // Refresh tools
    });

    // Handle elicitation requests from the server
    this.client.setRequestHandler(ElicitRequestSchema, async (request) => {
      console.log('[MCP Client SDK] Elicitation request received:', request);
      
      try {
        // If an elicitation callback is set, use it
        if (this.onElicitationRequest) {
          const userResponse = await this.onElicitationRequest(request.params);
          
          // Validate response format
          if (!userResponse || typeof userResponse.action !== 'string') {
            throw new Error('Invalid elicitation response format');
          }
          
          // Ensure action is valid
          const validActions = ['accept', 'decline', 'cancel'];
          if (!validActions.includes(userResponse.action)) {
            throw new Error(`Invalid action: ${userResponse.action}. Must be one of: ${validActions.join(', ')}`);
          }
          
          return {
            action: userResponse.action,
            content: userResponse.action === 'accept' ? userResponse.content : undefined
          };
        } else {
          // Default behavior: decline all elicitation requests
          console.warn('[MCP Client SDK] No elicitation handler set, declining request');
          return {
            action: 'decline'
          };
        }
      } catch (error) {
        console.error('[MCP Client SDK] Error handling elicitation request:', error);
        // Return cancel on error
        return {
          action: 'cancel'
        };
      }
    });
  }

  async listTools() {
    try {
      if (!this.client) {
        throw new Error('Client not connected');
      }

      const result = await this.client.listTools();
      this.tools = result.tools || [];

      console.log('[MCP Client SDK] Tools loaded:', this.tools.length);

      if (this.onToolsUpdated) {
        this.onToolsUpdated(this.tools);
      }

      return { success: true, tools: this.tools };
    } catch (error) {
      console.error('[MCP Client SDK] Error listing tools:', error);
      return { success: false, error: error.message };
    }
  }

  // Call a tool using SDK
  async callTool(name, args = {}) {
    try {
      console.log(`[MCP Client SDK] Calling tool ${name} with:`, args);
      
      if (!this.client) {
        throw new Error('Client not connected');
      }
      
      // CRITICAL FIX: Pass timeout option as THIRD parameter for tool calls that may trigger elicitation
      // This gives the user 5 minutes to fill out elicitation forms
      // callTool signature: callTool(params, resultSchema?, options?)
      const result = await this.client.callTool(
        { name, arguments: args },
        undefined, // resultSchema - use default
        {
          timeout: 300000, // 5 minutes in milliseconds
          resetTimeoutOnProgress: false
        }
      );
      
      console.log('[MCP Client SDK] Tool result:', result);
      return { success: true, result: result };
      
    } catch (error) {
      console.error(`[MCP Client SDK] Tool call failed:`, error);
      return { success: false, error: error.message };
    }
  }

  // Parse tool call from string input (e.g., "create_user name:John email:john@test.com")
  parseToolCall(input) {
    const parts = input.trim().split(/\s+/);
    const toolName = parts[0];
    const args = {};
    
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i];
      if (part.includes(':')) {
        const [key, ...valueParts] = part.split(':');
        args[key] = valueParts.join(':');
      }
    }
    
    return { toolName, args };
  }

  // Get tool by name
  getTool(name) {
    return this.tools.find(tool => tool.name === name);
  }

  // Check if connected
  isConnected() {
    return this.connected;
  }

  // Get connection status
  getStatus() {
    return {
      connected: this.connected,
      transport: this.transport ? 'SDK' : null,
      toolsCount: this.tools.length,
      notificationsCount: this.notifications.length
    };
  }

  /**
   * Set up elicitation handler for interactive user input
   * @param {function} handler - Async function that takes (request) and returns {action, content}
   * 
   * Example usage:
   * client.setElicitationHandler(async (request) => {
   *   const response = await showUserPrompt(request.message, request.requestedSchema);
   *   return {
   *     action: response.userAccepted ? 'accept' : 'decline',
   *     content: response.userAccepted ? response.data : undefined
   *   };
   * });
   */
  setElicitationHandler(handler) {
    if (typeof handler !== 'function') {
      throw new Error('Elicitation handler must be a function');
    }
    this.onElicitationRequest = handler;
  }

  /**
   * Remove elicitation handler (will default to declining all requests)
   */
  clearElicitationHandler() {
    this.onElicitationRequest = null;
  }

  // Disconnect
  async disconnect() {
    if (this.client && this.connected) {
      try {
        await this.client.close();
      } catch (error) {
        console.error('[MCP Client SDK] Error during disconnect:', error);
      }
    }
    
    this.connected = false;
    this.client = null;
    this.transport = null;
    this.tools = [];
    this.notifications = [];
  }

  // Static methods for utility functions
  
  /**
   * Create a new MCPClient instance and connect to server
   * @param {string} serverUrl - The server URL to connect to
   * @returns {Promise<MCPClient>} Connected client instance
   */
  static async createAndConnect(serverUrl = "http://localhost:3101/mcp") {
    const client = new MCPClient(serverUrl);
    const result = await client.connect();
    
    if (!result.success) {
      throw new Error(`Failed to connect: ${result.error}`);
    }
    
    return client;
  }

  /**
   * Quick tool call without maintaining a persistent connection
   * @param {string} serverUrl - The server URL
   * @param {string} toolName - Name of the tool to call
   * @param {object} args - Arguments for the tool
   * @returns {Promise<object>} Tool call result
   */
  static async quickToolCall(serverUrl, toolName, args = {}) {
    const client = await MCPClient.createAndConnect(serverUrl);
    try {
      const result = await client.callTool(toolName, args);
      return result;
    } finally {
      await client.disconnect();
    }
  }

  /**
   * Get available tools from server
   * @param {string} serverUrl - The server URL
   * @returns {Promise<Array>} Array of available tools
   */
  static async getAvailableTools(serverUrl) {
    const client = await MCPClient.createAndConnect(serverUrl);
    try {
      const result = await client.listTools();
      return result.tools || [];
    } finally {
      await client.disconnect();
    }
  }
}
