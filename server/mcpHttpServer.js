import express from "express";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { 
  CallToolRequestSchema, 
  ListToolsRequestSchema,
  InitializeRequestSchema
} from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";

const SESSION_ID_HEADER_NAME = "Mcp-Session-Id";
const JSON_RPC = "2.0";

export class MCPServer {
  constructor() {
    // Create a single shared Server instance for all sessions
    this.server = new Server({
      name: "mcp-elicitation-demo-server",
      version: "1.0.0"
    }, {
      capabilities: {
        tools: {},
        logging: {}
      }
    });

    // Set up handlers once for the shared server instance
    this.setupServerHandlers();

    // To support multiple simultaneous connections
    // Each session gets its own transport, but shares the same server
    this.transports = {}; // Map of sessionId -> transport
    this.toolsDefinition = null;
    this.users = new Map(); // Shared across all sessions
    this.toolInterval = undefined;
    this.singleGreetToolName = "single-greet";
    this.multiGreetToolName = "multi-great";
  }

  /**
   * Case-insensitive header lookup
   */
  getSessionIdFromHeaders(headers) {
    // Try the exact header name first
    if (headers[SESSION_ID_HEADER_NAME]) {
      return headers[SESSION_ID_HEADER_NAME];
    }
    
    // Try lowercase version
    const lowerName = SESSION_ID_HEADER_NAME.toLowerCase();
    if (headers[lowerName]) {
      return headers[lowerName];
    }
    
    // Try common variations
    const variations = ['mcp-session-id', 'MCP-Session-Id', 'MCP-SESSION-ID'];
    for (const variation of variations) {
      if (headers[variation]) {
        return headers[variation];
      }
    }
    
    return null;
  }

  generateUserId() {
    return "u_" + Math.random().toString(36).slice(2, 10);
  }

  // Set up handlers for the shared server instance
  setupServerHandlers() {
    
    // Register tool call handler with the shared server instance
    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      console.log(`[MCP Server] Tool call requested`);
      //IMPORTANT extra.sessionId has the wrong value here - it is always the last connected client's sessionId
      const sessionId = this.getSessionIdFromHeaders(extra.requestInfo.headers);
      // Pass the server instance so elicitInput uses the correct server
      return await this.handleToolCall(request.params, sessionId);
    });

  }

  // Direct method to handle tools/list requests
  async handleToolsList() {
    console.log("[MCP Server] Tools list requested - generating tools...");
    
    this.singleGreetToolName = `single-greeting-${randomUUID()}`;
    
    // Tool that returns a single greeting
    const singleGreetTool = {
      name: this.singleGreetToolName,
      description: "Greet the user once.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Name of the person to greet" }
        },
        required: ["name"]
      }
    };

    // Tool that sends multiple messages with notifications
    const multiGreetTool = {
      name: this.multiGreetToolName,
      description: "Greet the user multiple times with delay in between.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Name of the person to greet" },
          times: { type: "number", description: "Number of times to greet" }
        },
        required: ["name"]
      }
    };

    // Create user tool with elicitation support
    const createUserTool = {
      name: "create_user",
      description: "Create a new user account with name, email, and optional role. Uses elicitation to request missing required information interactively.",
      inputSchema: {
        type: "object",
        properties: {
          name: { 
            type: "string", 
            description: "Full name of the user (if not provided, will be requested via elicitation)" 
          },
          email: { 
            type: "string", 
            format: "email", 
            description: "Email address (if not provided, will be requested via elicitation)" 
          },
          role: { 
            type: "string", 
            enum: ["user", "admin"], 
            description: "Role for the account (defaults to 'user' if not specified)" 
          }
        },
        required: [] // Made optional to demonstrate elicitation - tool will request missing fields
      }
    };

    const toolsResult = {
      tools: [singleGreetTool, multiGreetTool, createUserTool]
    };
    console.log("[MCP Server] Returning tools:", toolsResult.tools.map(t => t.name));
    return toolsResult;
  }

  // Direct method to handle tools/call requests
  async handleToolCall(params, sessionId = null) {
    const { name, arguments: args } = params;
    console.log(`[MCP Server] Tool call requested: ${name} with args:`, args);
    console.log(`[MCP Server] Using sessionId: ${sessionId}`);

    // Create sendNotification function based on context
    let sendNotification;
    if (sessionId) {
      // Called from JSON handler
      sendNotification = async (msg) => {
        await this.sendNotificationViaSSE(sessionId, msg);
    };
    } else {
      // No notification support
      sendNotification = async () => {};
    }
    
    if (name.startsWith("single-greeting-")) {
      return await this.handleSingleGreet(args);
    }
    
    if (name === this.multiGreetToolName) {
      return await this.handleMultiGreet(args, sendNotification);
    }
    
    if (name === "create_user") {
      return await this.handleCreateUser(args, { sendNotification, server });
    }
    
    throw new Error(`Unknown tool: ${name}`);
  }

  async handleSingleGreet(args) {
    const { name } = args;
    console.log(`[Tool] Single greet for: ${name}`);
    
    return {
      content: [{
        type: 'text',
        text: `Hey ${name}! Welcome to the MCP StreamableHTTP world!`
      }],
      isError: false
    };
  }

  async handleMultiGreet(args, sendNotification) {
    const { name, times = 3 } = args;
    console.log(`[Tool] Multi greet for: ${name}, ${times} times`);
    
    // Send multiple notifications with delays
    for (let i = 1; i <= times; i++) {
      if (sendNotification) {
        const message = {
          method: "notifications/message",
          params: { 
            level: "info", 
            data: `Greeting ${i}/${times}: Hello ${name}!` 
          }
        };
        await sendNotification(message);
      }
      
      // Add delay between greetings
      if (i < times) {
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
    
    return {
      content: [{
        type: 'text',
        text: `Sent ${times} greetings to ${name}!`
      }],
      isError: false
    };
  }

  async handleCreateUser(args, extra) {
    const { name, email, role } = args;
    const { sendNotification, server } = extra;
    
    console.log(`[MCP Tool] create_user called with args:`, { name, email, role });
    console.log(`[MCP Tool] Has server instance:`, !!server);

    // Check for missing required fields and use proper MCP elicitation
    if (!name || !email) {
      const missing = [];
      const properties = {};
      
      if (!name) {
        missing.push('name');
        properties.name = {
          type: 'string',
          title: 'Full Name',
          description: 'Your full name (e.g., John Doe)',
          minLength: 2,
          maxLength: 50
        };
      }
      
      if (!email) {
        missing.push('email');
        properties.email = {
          type: 'string',
          title: 'Email Address', 
          description: 'Your email address (e.g., john@example.com)',
          format: 'email'
        };
      }

      // Add role as optional field in elicitation
      properties.role = {
        type: 'string',
        title: 'User Role',
        description: 'Select a role for the user account',
        enum: ['user', 'admin'],
        enumNames: ['Regular User', 'Administrator'],
        default: 'user'
      };

      // Send notification about elicitation need
      const elicitationMessage = `Missing required information: ${missing.join(', ')}. Please provide the missing details to create the user account.`;
      
      if (sendNotification) {
        const notification = {
          method: "notifications/message",
          params: { 
            level: "info", 
            data: elicitationMessage 
          }
        };
        await sendNotification(notification);
      }

      // Use proper MCP elicitation format
      try {
        console.log('[MCP Tool] Starting elicitation for missing fields:', missing);
        console.log('[MCP Tool] Elicitation schema:', {
          type: "object",
          properties: properties,
          required: missing
        });
        
        // Pass timeout option to give user 5 minutes to fill the form
        const elicitOptions = {
          timeout: 300000, // 5 minutes in milliseconds
          resetTimeoutOnProgress: false
        };
        
        console.log('[MCP Tool] 🕐 Calling elicitInput with timeout:', elicitOptions.timeout, 'ms (5 minutes)');
        console.log('[MCP Tool] 📝 Elicitation options:', JSON.stringify(elicitOptions));
        
        // Use the server instance passed from the handler (not this.server)
        if (!server) {
          throw new Error('No server instance available for elicitation');
        }
        
        const startTime = Date.now();
        const elicitationResult = await server.elicitInput({
          message: "Please provide the required user information to create the account:",
          requestedSchema: {
            type: "object",
            properties: properties,
            required: missing // Only require the missing fields
          }
        }, elicitOptions);
        
        const elapsed = Date.now() - startTime;
        console.log('[MCP Tool] ⏱️  Elicitation completed in:', elapsed, 'ms');
        console.log('[MCP Tool] Elicitation result:', elicitationResult);

        // Handle elicitation response
        if (elicitationResult?.action === "accept" && elicitationResult.content) {
          // Use elicited data to fill missing fields
          const elicitedName = elicitationResult.content.name || name;
          const elicitedEmail = elicitationResult.content.email || email;
          const elicitedRole = elicitationResult.content.role || role || 'user';

          // Validate we now have all required fields
          if (!elicitedName || !elicitedEmail) {
            if (sendNotification) {
              await sendNotification({
                method: "notifications/message",
                params: { 
                  level: "error", 
                  data: "Still missing required information after elicitation" 
                }
              });
            }
            return {
              content: [{
                type: 'text',
                text: 'Failed to create user: Missing required information (name and email are required)'
              }],
              isError: true
            };
          }

          // Create user with elicited data
          return await this.createUserWithData(elicitedName, elicitedEmail, elicitedRole, sendNotification);

        } else if (elicitationResult?.action === "decline") {
          if (sendNotification) {
            await sendNotification({
              method: "notifications/message",
              params: { 
                level: "info", 
                data: "User creation declined by user" 
              }
            });
          }
          return {
            content: [{
              type: 'text',
              text: 'User creation was declined. No user account was created.'
            }],
            isError: false
          };

        } else if (elicitationResult?.action === "cancel") {
          if (sendNotification) {
            await sendNotification({
              method: "notifications/message",
              params: { 
                level: "info", 
                data: "User creation cancelled by user" 
              }
            });
          }
          return {
            content: [{
              type: 'text',
              text: 'User creation was cancelled. No user account was created.'
            }],
            isError: false
          };

        } else {
          // Unexpected elicitation result
          if (sendNotification) {
            await sendNotification({
              method: "notifications/message",
              params: { 
                level: "error", 
                data: "Unexpected elicitation response format" 
              }
            });
          }
          return {
            content: [{
              type: 'text',
              text: 'User creation failed due to unexpected response format'
            }],
            isError: true
          };
        }

      } catch (error) {
        console.error('[MCP Tool] Elicitation error:', error);
        if (sendNotification) {
          await sendNotification({
            method: "notifications/message",
            params: { 
              level: "error", 
              data: `Elicitation failed: ${error.message}` 
            }
          });
        }
        
        // Fallback to simple error message with required fields
        return {
          content: [{
            type: 'text',
            text: `Cannot create user: Missing required fields (${missing.join(', ')}). ` +
                  `Please provide: ${JSON.stringify(properties, null, 2)}`
          }],
          isError: true
        };
      }
    }

    // All required fields provided, create user directly
    const finalRole = role || 'user';
    return await this.createUserWithData(name, email, finalRole, sendNotification);
  }

  // Helper method to create user with validated data
  async createUserWithData(name, email, role, sendNotification) {
    const id = this.generateUserId();
    const user = { 
      id, 
      name, 
      email, 
      role, 
      createdAt: new Date().toISOString() 
    };
    
    this.users.set(id, user);
    console.log(`[MCP Tool] Created user:`, user);

    // Send success notification with progress
    if (sendNotification) {
      await sendNotification({
        method: "notifications/message",
        params: { 
          level: "info", 
          data: `Creating user account for ${name}...` 
        }
      });

      // Simulate some processing time
      await new Promise(resolve => setTimeout(resolve, 500));

      await sendNotification({
        method: "notifications/message",
        params: { 
          level: "info", 
          data: `User ${name} created successfully with role '${role}' and ID: ${id}` 
        }
      });
    }

    return {
      content: [{
        type: 'text',
        text: `✅ Successfully created ${role} account!\n\n` +
              `User Details:\n` +
              `• ID: ${id}\n` +
              `• Name: ${name}\n` +
              `• Email: ${email}\n` +
              `• Role: ${role}\n` +
              `• Created: ${user.createdAt}\n\n` +
              `The user account is now active and ready to use.`
      }],
      isError: false
    };
  }

  async handleGetRequest(req, res) {
    console.log("GET request received");
    console.log("GET headers:", req.headers);
    console.log("GET query:", req.query);
    
    // Check for session ID in headers first (StreamableHTTP protocol), then query params (EventSource fallback)
    let sessionId = this.getSessionIdFromHeaders(req.headers) || req.query.sessionId;
    
    console.log("Session ID found:", sessionId);
    
    if (!sessionId) {
      console.log("No session ID in GET request headers or query");
      res.status(400).json(this.createErrorResponse("Bad Request: Mcp-Session-Id header is required for SSE stream."));
      return;
    }
    
    if (!this.transports[sessionId]) {
      console.log(`Session ${sessionId} not found in transports`);
      console.log("Available sessions:", Object.keys(this.transports));
      res.status(400).json(this.createErrorResponse("Bad Request: invalid session ID - session not found."));
      return;
    }
    
    console.log(`Establishing SSE stream for session ${sessionId}`);
    const transport = this.transports[sessionId];
    
    try {
      await transport.handleRequest(req, res);
      
      // Send initial connection message and stream some messages
      // Use setTimeout to ensure the SSE connection is established first
      await this.streamMessages(transport);
      
    } catch (error) {
      console.error("Error handling GET request:", error);
      if (!res.headersSent) {
        res.status(500).json(this.createErrorResponse(`Internal error: ${error.message}`));
      }
    }
  }

  async handlePostRequest(req, res) {
  console.log("POST request received");
  
  const sessionId = this.getSessionIdFromHeaders(req.headers);
  
  // Handle initialize request - create a new transport and connect to shared server
  if (!sessionId && this.isInitializeRequest(req.body)) {
    const newSessionId = randomUUID();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => newSessionId
    });
    
    // Store the transport for this session (using shared server instance)
    this.transports[newSessionId] = transport;
    
    // Set up transport cleanup on close
    transport.onclose = () => {
      console.log(`[MCP Server] Transport closed for session ${newSessionId}`);
      delete this.transports[newSessionId];
    };
    
    console.log(`[MCP Server] Created new session ${newSessionId} using shared server instance`);
    
    // Connect the shared server instance to this transport
    await this.server.connect(transport);
    await transport.handleRequest(req, res, req.body);
    return;
  }
  
  // For regular requests, handle directly to get JSON response
  if (!sessionId || !this.transports[sessionId]) {
    res.status(400).json(this.createErrorResponse("Bad Request: invalid session ID"));
    return;
  }
  
  try {
    // Parse the JSON-RPC request
    const request = req.body;
    
    // Handle different methods - prefer transport for proper server behavior, fallback to direct
    if (request.method === 'tools/list') {
      const result = await this.handleToolsList();
      
      res.json({
        jsonrpc: "2.0",
        id: request.id,
        result: result
      });
      return;
    }
    
    if (request.method === 'tools/call') {
      const transport = this.transports[sessionId];
      await transport.handleRequest(req, res, req.body);
      return;
    }
    
    // For other requests, use the transport
    const transport = this.transports[sessionId];
    await transport.handleRequest(req, res, req.body);
    
  } catch (error) {
    console.error("Error handling POST request:", error);
    res.status(500).json(this.createErrorResponse(`Internal error: ${error.message}`));
  }
  }

// Send notifications via the SSE stream (GET connection)
  async sendNotificationViaSSE(sessionId, notification) {
    const transport = this.transports[sessionId];
    if (transport) {
      await this.sendNotification(transport, notification);
    }
  }

  async streamMessages(transport) {
    try {
      // based on LoggingMessageNotificationSchema to trigger setNotificationHandler on client
      const message ={
        method: "notifications/message",
        params: { level: "info", data: "SSE Connection established" },
      };

      this.sendNotification(transport, message);

      let messageCount = 0;

      const interval = setInterval(async () => {
        messageCount++;

        const data = `Message ${messageCount} at ${new Date().toISOString()}`;

        const message = {
          method: "notifications/message",
          params: { level: "info", data: data },
        };

        try {
          this.sendNotification(transport, message);

          if (messageCount === 2) {
            clearInterval(interval);

            const message = {
              method: "notifications/message",
              params: { level: "info", data: "Streaming complete!" },
            };

            this.sendNotification(transport, message);
          }
        } catch (error) {
          console.error("Error sending message:", error);
          clearInterval(interval);
        }
      }, 1000);
    } catch (error) {
      console.error("Error sending message:", error);
    }
  }

  async sendNotification(transport, notification) {
    try {
      const message = {
        jsonrpc: JSON_RPC,
        ...notification
      };
      await transport.send(message);
    } catch (error) {
      console.error("Error sending notification:", error);
    }
  }

  createErrorResponse(message) {
    return {
      jsonrpc: JSON_RPC,
      error: {
        code: -32000,
        message: message,
      },
      id: randomUUID(),
    };
  }

  isInitializeRequest(body) {
    const isInitial = (data) => {
      try {
        const result = InitializeRequestSchema.safeParse(data);
        return result.success;
      } catch (error) {
        return false;
      }
    };
    
    if (Array.isArray(body)) {
      return body.some(request => isInitial(request));
    }
    return isInitial(body);
  }

  async cleanup() {
    console.log('[MCP Server] Cleaning up...');
    
    // Clear tool interval
    if (this.toolInterval) {
      clearInterval(this.toolInterval);
      this.toolInterval = undefined;
    }
    
    // Close all transports
    for (const sessionId in this.transports) {
      try {
        const transport = this.transports[sessionId];
        if (transport) {
          await transport.close();
        }
        delete this.transports[sessionId];
      } catch (error) {
        console.error(`Error closing session ${sessionId}:`, error);
      }
    }
    
    // Close the shared server instance
    if (this.server) {
      try {
        await this.server.close();
        console.log('[MCP Server] Shared server instance closed');
      } catch (error) {
        console.error('Error closing shared server:', error);
      }
    }
  }
}

export function createMcpHttpServer({ port = 3101 } = {}) {
  const app = express();

  // Add CORS support BEFORE other middleware
  app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Mcp-Session-Id');
    res.header('Access-Control-Expose-Headers', 'Mcp-Session-Id');
    if (req.method === 'OPTIONS') {
      res.sendStatus(200);
    } else {
      next();
    }
  });

  app.use(express.json());

  // Create MCP server wrapper with a single shared Server instance
  // Each session will get its own transport, but share the same server
  const mcpServer = new MCPServer();

  // Single endpoint that supports both POST and GET methods (StreamableHTTP requirement)
  const MCP_ENDPOINT = "/mcp";
  
  app.post(MCP_ENDPOINT, async (req, res) => {
    await mcpServer.handlePostRequest(req, res);
  });

  app.get(MCP_ENDPOINT, async (req, res) => {
    await mcpServer.handleGetRequest(req, res);
  });

  const httpServer = app.listen(port, () => {
  });

  // CRITICAL FIX: Set HTTP server timeout to 5 minutes to support elicitation
  // This allows the server to keep connections open while waiting for user input
  httpServer.timeout = 300000; // 5 minutes in milliseconds
  httpServer.keepAliveTimeout = 300000; // 5 minutes
  httpServer.headersTimeout = 310000; // Slightly more than keepAliveTimeout

  // Cleanup on process exit
  process.on('SIGINT', async () => {
    console.log('[MCP-HTTP] Shutting down...');
    await mcpServer.cleanup();
    httpServer.close();
    process.exit(0);
  });

  return { app, server: httpServer, mcpServer: mcpServer };
}
