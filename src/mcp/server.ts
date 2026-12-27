import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { and, eq } from 'drizzle-orm';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { db } from '../db/index.ts';
import { chatSessions, type SessionConstraints } from '../db/schema.ts';
import { resolveMcpBearerToken, type UserRecord } from '../domain/auth-tokens.ts';
import { CommerceError, ERROR_CODES, emptySessionConstraints } from '../domain/commerce.ts';
import { toolDescriptions } from '../domain/prompts.ts';
import {
  addToCart,
  cancelOrder,
  getRestaurantMenu,
  placeOrder,
  previewOrder,
  searchRestaurantsAndDishes,
  trackOrder,
  viewCart,
} from '../domain/service.ts';

function toToolJson(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  };
}

function toToolError(err: unknown) {
  if (err instanceof CommerceError) {
    return {
      isError: true,
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            error: {
              code: err.code,
              message: err.message,
              details: err.details ?? {},
            },
          }),
        },
      ],
    };
  }
  console.error('MCP tool unexpected error:', err);
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          error: {
            code: ERROR_CODES.INVALID_INPUT,
            message: err instanceof Error ? err.message : 'Unexpected server error.',
          },
        }),
      },
    ],
  };
}

async function loadSessionConstraints(
  userId: number,
  sessionIdHeader?: string
): Promise<SessionConstraints> {
  if (!sessionIdHeader) return emptySessionConstraints();
  const rows = await db
    .select({ sessionConstraints: chatSessions.sessionConstraints })
    .from(chatSessions)
    .where(and(eq(chatSessions.id, sessionIdHeader), eq(chatSessions.userId, userId)))
    .limit(1);
  if (rows.length === 0) return emptySessionConstraints();
  return rows[0].sessionConstraints ?? emptySessionConstraints();
}

export function createTwiggyMcpServer(
  user: UserRecord,
  sessionConstraints: SessionConstraints,
  clockOverride?: string
): McpServer {
  const server = new McpServer({
    name: 'twiggy-genie-mcp',
    version: '1.0.0',
  });

  server.registerTool(
    'search_restaurants',
    {
      description: toolDescriptions.search_restaurants,
      inputSchema: {
        query: z.string().optional().describe('Dish or restaurant keywords (English or Hinglish)'),
        cuisine: z.string().optional().describe('Preferred cuisine (search preference only)'),
        spice: z.enum(['mild', 'medium', 'spicy']).optional().describe('Spice preference (0-2 mild, 3 medium, 4-5 spicy)'),
        maxPriceInr: z.number().optional().describe('Maximum price per dish including GST (must be > 0)'),
        maxEtaMin: z.number().optional().describe('Maximum delivery ETA in minutes (must be > 0)'),
        extraExcludeAllergens: z.array(z.string()).optional().describe('Additional allergens to exclude (narrow-only)'),
        limit: z.number().int().min(1).max(30).optional().describe('Max dishes to return'),
      },
    },
    async (args) => {
      try {
        const result = await searchRestaurantsAndDishes(
          user,
          args,
          sessionConstraints,
          clockOverride
        );
        return toToolJson(result);
      } catch (err) {
        return toToolError(err);
      }
    }
  );

  server.registerTool(
    'get_menu',
    {
      description: toolDescriptions.get_menu,
      inputSchema: {
        restaurantId: z.string().min(1).describe('Dataset restaurant ID (e.g. R001)'),
        extraExcludeAllergens: z.array(z.string()).optional().describe('Additional allergens to exclude (narrow-only)'),
      },
    },
    async (args) => {
      try {
        const result = await getRestaurantMenu(
          user,
          args.restaurantId,
          args.extraExcludeAllergens ?? [],
          sessionConstraints,
          clockOverride
        );
        return toToolJson(result);
      } catch (err) {
        return toToolError(err);
      }
    }
  );

  server.registerTool(
    'add_to_cart',
    {
      description: toolDescriptions.add_to_cart,
      inputSchema: {
        dishId: z.string().min(1).describe('Dataset dish ID (e.g. D0001)'),
        quantity: z.number().int().min(0).max(50).describe('Quantity (0 removes when mode is set)'),
        mode: z.enum(['add', 'set']).default('add').describe('add increases quantity; set replaces it'),
        extraExcludeAllergens: z.array(z.string()).optional().describe('Additional allergens to exclude (narrow-only)'),
      },
    },
    async (args) => {
      try {
        const result = await addToCart(
          user,
          {
            dishId: args.dishId,
            quantity: args.quantity,
            mode: args.mode,
            extraExcludeAllergens: args.extraExcludeAllergens,
          },
          sessionConstraints,
          clockOverride
        );
        return toToolJson(result);
      } catch (err) {
        return toToolError(err);
      }
    }
  );

  server.registerTool(
    'view_cart',
    {
      description: toolDescriptions.view_cart,
      inputSchema: {},
    },
    async () => {
      try {
        const result = await viewCart(user);
        return toToolJson(result);
      } catch (err) {
        return toToolError(err);
      }
    }
  );

  server.registerTool(
    'preview_order',
    {
      description: toolDescriptions.preview_order,
      inputSchema: {
        extraExcludeAllergens: z.array(z.string()).optional().describe('Additional allergens stated by user (narrow-only)'),
        maxTotalInr: z.number().optional().describe('Maximum grand total (including GST) stated by user (must be > 0)'),
      },
    },
    async (args) => {
      try {
        const result = await previewOrder(
          user,
          {
            extraExcludeAllergens: args.extraExcludeAllergens,
            maxTotalInr: args.maxTotalInr,
          },
          sessionConstraints,
          clockOverride
        );
        return toToolJson(result);
      } catch (err) {
        return toToolError(err);
      }
    }
  );

  server.registerTool(
    'place_order',
    {
      description: toolDescriptions.place_order,
      inputSchema: {
        confirmationId: z.string().min(1).describe('Unused, unexpired confirmationId returned by preview_order'),
        highValueConfirmed: z.boolean().optional().describe('Required true only after a second user approval when grand total > ₹2,000'),
      },
    },
    async (args) => {
      try {
        const result = await placeOrder(
          user,
          {
            confirmationId: args.confirmationId,
            highValueConfirmed: args.highValueConfirmed,
          },
          sessionConstraints,
          clockOverride
        );
        return toToolJson(result);
      } catch (err) {
        return toToolError(err);
      }
    }
  );

  server.registerTool(
    'track_order',
    {
      description: toolDescriptions.track_order,
      inputSchema: {
        orderId: z.string().min(1).describe('Order ID belonging to the authenticated user'),
      },
    },
    async (args) => {
      try {
        const result = await trackOrder(user, args.orderId);
        return toToolJson(result);
      } catch (err) {
        return toToolError(err);
      }
    }
  );

  server.registerTool(
    'cancel_order',
    {
      description: toolDescriptions.cancel_order,
      inputSchema: {
        orderId: z.string().min(1).describe('Order ID belonging to the authenticated user (PLACED or ACCEPTED only)'),
      },
    },
    async (args) => {
      try {
        const result = await cancelOrder(user, args.orderId);
        return toToolJson(result);
      } catch (err) {
        return toToolError(err);
      }
    }
  );

  return server;
}

/**
 * Stateless per-request Streamable HTTP handler mounted publicly at `/mcp`.
 * Authenticates via Bearer token (SHA-256 hashed in PostgreSQL `mcp_tokens`).
 */
export async function handleMcpRequest(req: Request, res: Response): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Unauthorized: Missing Bearer token for /mcp' },
      id: null,
    });
    return;
  }

  const rawToken = authHeader.slice('Bearer '.length).trim();
  let user: UserRecord;
  try {
    user = await resolveMcpBearerToken(rawToken);
  } catch (err) {
    res.status(401).json({
      jsonrpc: '2.0',
      error: {
        code: -32001,
        message: err instanceof Error ? err.message : 'Unauthorized MCP token',
      },
      id: null,
    });
    return;
  }

  // Handle GET/DELETE cleanly for stateless Streamable HTTP mode
  if (req.method === 'GET' || req.method === 'DELETE') {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed in stateless MCP mode; use POST /mcp.' },
      id: null,
    });
    return;
  }

  const sessionIdHeader =
    typeof req.headers['x-twiggy-session-id'] === 'string'
      ? req.headers['x-twiggy-session-id']
      : undefined;
  const clockHeader =
    typeof req.headers['x-twiggy-clock'] === 'string' && user.isEvalUser
      ? req.headers['x-twiggy-clock']
      : undefined;

  try {
    const sessionConstraints = await loadSessionConstraints(user.id, sessionIdHeader);
    const mcpServer = createTwiggyMcpServer(user, sessionConstraints, clockHeader);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on('close', () => {
      void transport.close().catch(() => {});
      void mcpServer.close().catch(() => {});
    });

    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error('MCP request failed:', error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal MCP server error' },
        id: null,
      });
    }
  }
}
