const express = require('express');
const router = express.Router();
const serverController = require('../controllers/v1/server.controller');
const oauth2Controller = require('../controllers/oauth2.controller');
const mcpController = require('../controllers/mcp.controller');

// Well-known endpoints for mobile app discovery
router.get('/tradetally-config.json', serverController.getWellKnownConfig);

// OpenID Connect Discovery
router.get('/openid-configuration', oauth2Controller.openidConfiguration);

// JWKS (JSON Web Key Set) for JWT verification
router.get('/jwks.json', oauth2Controller.jwks);

// OAuth 2.0 Authorization Server Metadata (RFC 8414), used by MCP clients
router.get('/oauth-authorization-server', oauth2Controller.authorizationServerMetadata);

// OAuth 2.0 Protected Resource Metadata (RFC 9728) for the MCP endpoint, at
// the root and at the path-suffixed location for /api/mcp
router.get('/oauth-protected-resource', mcpController.protectedResourceMetadata);
router.get('/oauth-protected-resource/api/mcp', mcpController.protectedResourceMetadata);

// Apple App Site Association for Passwords autofill & Universal Links
router.get('/apple-app-site-association', (req, res) => {
    res.set('Content-Type', 'application/json');
    res.json({
        applinks: {
            details: [
                {
                    appIDs: ['24Q6933PHJ.com.tradetally.ios'],
                    components: [
                        {
                            '/': '/open-app',
                            comment: 'Open TradeTally from links in email and other apps'
                        }
                    ]
                }
            ]
        },
        webcredentials: {
            apps: ['24Q6933PHJ.com.tradetally.ios']
        }
    });
});

// Additional discovery endpoints
router.get('/openapi.json', serverController.getOpenAPISpec);
router.get('/api-docs.json', serverController.getAPIDocumentation);

module.exports = router;
