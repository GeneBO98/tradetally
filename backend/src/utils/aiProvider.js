/**
 * Multi-provider AI utility
 * Supports Gemini, OpenAI, Claude, DeepSeek, Kimi, LM Studio, Ollama, and other OpenAI-compatible APIs
 */
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { fetchAiProviderUrl } = require('./urlSecurity');
const { summarizeUrlForLogging } = require('./logSanitizer');
const AICliProvider = require('./aiCliProvider');
const { resolveGeminiModel } = require('./geminiModels');

const IMAGE_CAPABLE_PROVIDERS = Object.freeze([
  'gemini',
  'openai',
  'claude',
  'ollama',
  'lmstudio',
  'local',
  'custom'
]);

const hasOwn = (object, property) => Object.prototype.hasOwnProperty.call(object, property);

const resolveMaxTokens = (options, fallback) => {
  if (!hasOwn(options, 'maxTokens')) return fallback;

  return Number.isSafeInteger(options.maxTokens) && options.maxTokens > 0
    ? options.maxTokens
    : null;
};

class AIProvider {
  /**
   * Generate a response from the configured AI provider
   * @param {string} prompt - The prompt to send
   * @param {Object} settings - Provider settings { provider, apiKey, apiUrl, modelName }
   * @param {Object} options - Generation options { maxTokens, temperature, system, images }
   *   `system` is sent as a true system message on providers that support one
   *   (OpenAI-compatible, Claude, Gemini) so instructions stay separate from
   *   user-supplied data; other providers get it prepended to the prompt.
   * @returns {Promise<string>} Generated text response
   */
  static async generateResponse(prompt, settings, options = {}) {
    if (options.images?.length && !IMAGE_CAPABLE_PROVIDERS.includes(settings.provider)) {
      throw new Error('Screenshot analysis is unavailable for this provider');
    }
    try {
      return await this.generateProviderResponse(prompt, settings, options);
    } catch (error) {
      if (options.images?.length && /image|vision|multimodal|media.?type|mime|content.?type|inline.?data|mmproj/i.test(error.message)) {
        const image_error = new Error('The configured AI model could not accept screenshots. Choose an image-capable model (such as Gemini, OpenAI, Claude, or a vision-capable Ollama, LM Studio, or OpenAI-compatible model) in Settings. No application credits were charged.');
        image_error.code = 'AI_IMAGE_INPUT_REJECTED';
        image_error.status = 400;
        throw image_error;
      }
      throw error;
    }
  }

  static async generateProviderResponse(prompt, settings, options = {}) {
    const { provider, apiKey, apiUrl, modelName } = settings;

    console.log(`[AI_PROVIDER] Using provider: ${provider}, model: ${modelName}`);

    switch (provider) {
      case 'gemini':
        return this.generateGemini(prompt, apiKey, modelName, options);

      case 'openai':
        return this.generateOpenAI(prompt, apiKey, modelName, 'https://api.openai.com/v1', options);

      case 'deepseek':
        if (!apiKey) {
          throw new Error('DeepSeek API key not configured');
        }
        return this.generateOpenAICompatible(prompt, apiKey, modelName || 'deepseek-chat', apiUrl || 'https://api.deepseek.com/v1', { ...options, provider: 'deepseek' });

      case 'kimi':
        if (!apiKey) {
          throw new Error('Kimi API key not configured');
        }
        return this.generateOpenAICompatible(prompt, apiKey, modelName || 'moonshot-v1-8k', apiUrl || 'https://api.moonshot.ai/v1', { ...options, provider: 'kimi' });

      case 'claude':
        return this.generateClaude(prompt, apiKey, modelName, options);

      case 'codex_cli':
      case 'claude_cli': {
        // Stored settings can outlive a role change. Check the actor at dispatch.
        const db = require('../config/database');
        const actor = settings.user_id && await db.query(
          'SELECT role FROM users WHERE id = $1 AND is_active = TRUE',
          [settings.user_id]
        );
        if (!['admin', 'owner'].includes(actor?.rows?.[0]?.role)) {
          const error = new Error('Host CLI AI providers require an active admin or owner');
          error.status = 403;
          throw error;
        }
        return AICliProvider.generateResponse(this.withInlineSystem(prompt, options), { provider, modelName });
      }

      case 'lmstudio':
      case 'ollama':
      case 'local':
      case 'custom':
        return this.generateOpenAICompatible(prompt, apiKey, modelName, apiUrl, { ...options, provider });

      case 'perplexity':
        return this.generateOpenAI(prompt, apiKey, modelName, 'https://api.perplexity.ai', options);

      default:
        // Default to OpenAI-compatible API
        return this.generateOpenAICompatible(prompt, apiKey, modelName, apiUrl, options);
    }
  }

  /**
   * For providers without a system role: prepend the system text to the prompt.
   */
  static withInlineSystem(prompt, options = {}) {
    const system = typeof options.system === 'string' ? options.system.trim() : '';
    return system ? `${system}\n\n${prompt}` : prompt;
  }

  /**
   * Generate using Gemini API
   */
  static async generateGemini(prompt, apiKey, modelName = null, options = {}) {
    if (!apiKey) {
      throw new Error('Gemini API key not configured');
    }

    const genAI = new GoogleGenerativeAI(apiKey);
    const system = typeof options.system === 'string' ? options.system.trim() : '';
    const model = genAI.getGenerativeModel({
      model: await resolveGeminiModel(apiKey, modelName),
      ...(system && { systemInstruction: system })
    });

    try {
      const result = await model.generateContent({
        contents: [{ role: 'user', parts: [{ text: prompt }, ...(options.images || []).flatMap((image, index) => [{ text: `Image ${index + 1}: ${image.file_name || 'Screenshot'}` }, { inlineData: { mimeType: image.mime_type, data: image.data } }])] }],
        generationConfig: {
          ...(options.maxTokens && { maxOutputTokens: options.maxTokens }),
          ...(options.temperature !== undefined && { temperature: options.temperature })
        }
      });
      const response = await result.response;
      return response.text();
    } catch (error) {
      console.error('[AI_PROVIDER] Gemini error:', options.sensitive ? 'Sensitive request failed' : error.message);
      throw new Error(`Gemini API error: ${error.message}`);
    }
  }

  /**
   * Generate using OpenAI API
   */
  static async generateOpenAI(prompt, apiKey, modelName = 'gpt-4o-mini', baseUrl = 'https://api.openai.com/v1', options = {}) {
    if (!apiKey) {
      throw new Error('OpenAI API key not configured');
    }

    const provider = baseUrl.includes('perplexity') ? 'perplexity' : 'openai';
    return this.generateOpenAICompatible(prompt, apiKey, modelName, baseUrl, { ...options, provider });
  }

  /**
   * Generate using Claude/Anthropic API
   */
  static async generateClaude(prompt, apiKey, modelName = 'claude-3-haiku-20240307', options = {}) {
    if (!apiKey) {
      throw new Error('Anthropic API key not configured');
    }

    try {
      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: modelName,
          // Anthropic requires a value even when other providers can delegate
          // the output ceiling to the model.
          max_tokens: resolveMaxTokens(options, 4096) || 8192,
          ...(typeof options.system === 'string' && options.system.trim() && { system: options.system.trim() }),
          messages: [{ role: 'user', content: options.images?.length
            ? [...options.images.flatMap((image, index) => [{ type: 'text', text: `Image ${index + 1}: ${image.file_name || 'Screenshot'}` }, { type: 'image', source: { type: 'base64', media_type: image.mime_type, data: image.data } }]), { type: 'text', text: prompt }]
            : prompt }]
        })
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error?.message || `HTTP ${response.status}`);
      }

      const data = await response.json();
      return data.content[0].text;
    } catch (error) {
      console.error('[AI_PROVIDER] Claude error:', options.sensitive ? 'Sensitive request failed' : error.message);
      throw new Error(`Claude API error: ${error.message}`);
    }
  }

  /**
   * Generate using OpenAI-compatible API (LM Studio, Ollama, etc.)
   */
  static buildOpenAIChatCompletionsUrl(apiUrl, provider = '') {
    if (!apiUrl) {
      throw new Error('OpenAI-compatible API URL not configured');
    }

    const url = new URL(apiUrl);
    url.pathname = url.pathname.replace(/\/+$/, '');

    const normalizedProvider = String(provider).toLowerCase();
    if (normalizedProvider === 'ollama' || normalizedProvider === 'lmstudio') {
      const normalizedPath = url.pathname.toLowerCase();
      if (!normalizedPath || normalizedPath === '/' || (normalizedProvider === 'ollama' && normalizedPath === '/api/generate')) {
        url.pathname = '/v1';
      }
    }

    if (!url.pathname.toLowerCase().endsWith('/chat/completions')) {
      url.pathname = `${url.pathname}/chat/completions`;
    }
    return url.toString();
  }

  static async generateOpenAICompatible(prompt, apiKey, modelName, apiUrl, options = {}) {
    if (options.provider === 'custom' && !String(modelName || '').trim()) {
      throw new Error('Custom AI model not configured');
    }

    const url = this.buildOpenAIChatCompletionsUrl(apiUrl, options.provider);

    console.log(`[AI_PROVIDER] Calling OpenAI-compatible API at: ${summarizeUrlForLogging(url)}`);

    const headers = {
      'Content-Type': 'application/json'
    };

    // Only add Authorization header if API key is provided
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    try {
      // Determine token parameter based on API target
      // OpenAI API uses max_completion_tokens; local/other APIs may still use max_tokens
      const isOpenAIAPI = apiUrl && apiUrl.includes('api.openai.com');

      // Reasoning models need a higher token limit because reasoning tokens
      // count toward the limit but don't produce visible output.
      const isReasoningModel = /^(o\d|gpt-5|deepseek-reasoner)/i.test(modelName);
      const tokenLimit = resolveMaxTokens(options, isReasoningModel ? 16384 : 4096);

      const tokenParam = tokenLimit
        ? (isOpenAIAPI
            ? { max_completion_tokens: tokenLimit }
            : { max_tokens: tokenLimit })
        : {};

      // OpenAI model capabilities change independently of model names. Omit
      // temperature for all OpenAI requests so newly released models cannot
      // reject our default value. Keep it for compatible providers that use it.
      const supportsTemperature = options.provider !== 'openai' && !isReasoningModel;

      const body = {
        model: modelName,
        messages: [
          {
            role: 'system',
            content: (typeof options.system === 'string' && options.system.trim())
              || 'You are a professional trading performance analyst helping traders improve their performance.'
          },
          {
            role: 'user',
            content: options.images?.length
              ? [{ type: 'text', text: prompt }, ...options.images.flatMap((image, index) => [{ type: 'text', text: `Image ${index + 1}: ${image.file_name || 'Screenshot'}` }, { type: 'image_url', image_url: { url: `data:${image.mime_type};base64,${image.data}`, detail: 'high' } }])]
              : prompt
          }
        ],
        ...tokenParam,
        ...(supportsTemperature && { temperature: options.temperature ?? 0.7 }),
        // Local thinking models can spend the whole token limit before they
        // answer. LM Studio ignores this for models without the setting.
        ...(options.provider === 'lmstudio' && options.reasoningEffort && { reasoning_effort: options.reasoningEffort })
      };

      const response = await fetchAiProviderUrl(options.provider || 'openai', url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
      });

      if (!response.ok) {
        let errorMessage = `HTTP ${response.status}`;
        try {
          const error = await response.json();
          errorMessage = error.error?.message || error.message || errorMessage;
        } catch (e) {
          // Response might not be JSON
        }
        throw new Error(errorMessage);
      }

      const data = await response.json();

      if (!options.sensitive) console.log('[AI_PROVIDER] Response structure:', JSON.stringify(data, null, 2).substring(0, 1000));

      if (!data.choices || data.choices.length === 0) {
        throw new Error('No response generated');
      }

      // Try standard content field first, then check alternative response formats
      const choice = data.choices[0];
      const content = choice.message?.content
        || choice.text
        || choice.message?.refusal;

      // Some models return content in the top-level output field
      const finalContent = content || data.output_text || data.output;

      if (!finalContent) {
        if (!options.sensitive) console.error('[AI_PROVIDER] Empty content. Full response:', JSON.stringify(data).substring(0, 2000));
        throw new Error('AI returned empty response');
      }

      return finalContent;
    } catch (error) {
      console.error('[AI_PROVIDER] OpenAI-compatible API error:', options.sensitive ? 'Sensitive request failed' : error.message);

      // Provide helpful error for connection issues
      if (error.code === 'ECONNREFUSED') {
        throw new Error(`Cannot connect to AI provider at ${apiUrl}. Make sure LM Studio/Ollama is running.`);
      }

      throw new Error(`AI Provider error: ${error.message}`);
    }
  }

  /**
   * Check if provider is configured correctly
   */
  static isConfigured(settings) {
    const { provider, apiKey, apiUrl, modelName } = settings;

    // Local providers don't require API key
    const localProviders = ['lmstudio', 'ollama', 'local'];
    if (localProviders.includes(provider)) {
      return !!apiUrl;
    }

    if (provider === 'codex_cli' || provider === 'claude_cli') {
      return true;
    }

    if (provider === 'custom') {
      return !!apiUrl && !!String(modelName || '').trim();
    }

    return !!apiKey;
  }
}

AIProvider.IMAGE_CAPABLE_PROVIDERS = IMAGE_CAPABLE_PROVIDERS;

module.exports = AIProvider;
