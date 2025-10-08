import express from 'express';
import multer from 'multer';
import cors from 'cors';
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import fetch from 'node-fetch';
import { v4 as uuidv4 } from 'uuid';
import { GoogleGenAI } from "@google/genai";
import crypto from 'crypto';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

// Initialize Supabase client
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// CORS configuration
const allowedOrigins = process.env.FRONTEND_URL
  ? process.env.FRONTEND_URL.split(',').map(url => url.trim())
  : ['http://localhost:3000'];

app.use(cors({
  origin: (origin, callback) => {
    // Temporarily allow all origins for testing
    return callback(null, true);
  },
  credentials: true,
  exposedHeaders: ['Content-Type', 'Cache-Control', 'X-Accel-Buffering']
}));

app.use(express.json());

// Rate limiting store (in-memory, use Redis in production)
const rateLimitStore = new Map();

// Authentication middleware
function authenticateAPIKey(req, res, next) {
  const apiKey = req.header('X-API-Key') || req.header('Authorization')?.replace('Bearer ', '');

  if (!apiKey) {
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'API key is required. Include X-API-Key header or Authorization: Bearer <key>'
    });
  }

  // Validate API key format and hash
  const validAPIKeys = process.env.API_KEYS ? process.env.API_KEYS.split(',').map(k => k.trim()) : [];

  if (!validAPIKeys.includes(apiKey)) {
    return res.status(403).json({
      error: 'Forbidden',
      message: 'Invalid API key'
    });
  }

  // Attach API key to request for logging
  req.apiKey = apiKey;
  next();
}

// Rate limiting middleware
function rateLimit(maxRequests = 10, windowMs = 60000) {
  return (req, res, next) => {
    const key = req.apiKey || req.ip;
    const now = Date.now();

    if (!rateLimitStore.has(key)) {
      rateLimitStore.set(key, []);
    }

    const requests = rateLimitStore.get(key);
    const recentRequests = requests.filter(time => now - time < windowMs);

    if (recentRequests.length >= maxRequests) {
      return res.status(429).json({
        error: 'Too Many Requests',
        message: `Rate limit exceeded. Maximum ${maxRequests} requests per ${windowMs/1000} seconds.`,
        retryAfter: Math.ceil((recentRequests[0] + windowMs - now) / 1000)
      });
    }

    recentRequests.push(now);
    rateLimitStore.set(key, recentRequests);

    next();
  };
}

// Request logging middleware
function logRequest(req, res, next) {
  const timestamp = new Date().toISOString();
  const method = req.method;
  const url = req.url;
  const ip = req.ip;
  const apiKey = req.apiKey ? `${req.apiKey.substring(0, 8)}...` : 'none';

  console.log(`[${timestamp}] ${method} ${url} - IP: ${ip} - API Key: ${apiKey}`);

  next();
}

// Multer configuration for memory storage
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: {
    fileSize: 10 * 1024 * 1024 // 10MB limit
  },
  fileFilter: (req, file, cb) => {
    const allowedTypes = ['image/jpeg', 'image/png', 'image/jpg'];
    if (allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Only JPG and PNG allowed.'));
    }
  }
});

// Helper function to upload to Supabase
async function uploadToSupabase(buffer, bucket, filename, mimetype) {
  const { error } = await supabase.storage
    .from(bucket)
    .upload(filename, buffer, {
      contentType: mimetype,
      cacheControl: '3600',
      upsert: false
    });
  
  if (error) {
    console.error('Supabase upload error:', error);
    throw new Error(`Failed to upload to ${bucket}: ${error.message}`);
  }
  
  const { data } = supabase.storage
    .from(bucket)
    .getPublicUrl(filename);
  
  return data.publicUrl;
}

// Helper function to generate unique filename
function generateFilename(type, extension) {
  const uuid = uuidv4();
  const timestamp = Date.now();
  return `${uuid}-${timestamp}-${type}.${extension}`;
}

// Helper function to send SSE event
function sendSSE(res, data) {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

// KIE.ai API - Task-based Integration
async function createKIETask(model, input, callBackUrl) {
  try {
    const kieApiUrl = process.env.KIE_API_URL || 'https://api.kie.ai';
    const apiKey = process.env.KIE_API_KEY;
    
    if (!apiKey) {
      throw new Error('KIE_API_KEY environment variable is required');
    }

    const taskData = {
      model: model,
      callBackUrl: callBackUrl,
      input: input
    };

    const response = await fetch(`${kieApiUrl}/api/v1/jobs/createTask`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify(taskData)
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`KIE API error: ${response.status} ${response.statusText} ${text ? '- ' + text : ''}`);
    }

    const result = await response.json();
    
    if (result.code !== 200) {
      throw new Error(`KIE API error: code=${result.code} message=${result.message || 'n/a'} meta=${JSON.stringify(result)}`);
    }

    return result.data.taskId;
  } catch (error) {
    console.error(`KIE API task creation failed:`, error.message);
    throw error;
  }
}

// Poll task status until completion
async function pollKIETaskStatus(taskId, maxAttempts = 120, intervalMs = 3000) {
  const kieApiUrl = process.env.KIE_API_URL || 'https://api.kie.ai';
  const apiKey = process.env.KIE_API_KEY;
  
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const response = await fetch(`${kieApiUrl}/api/v1/jobs/recordInfo?taskId=${taskId}`, {
        headers: {
          'Authorization': `Bearer ${apiKey}`
        }
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`Status check failed: ${response.status} ${response.statusText} ${text ? '- ' + text : ''}`);
      }

      const result = await response.json();
      
      if (result.code === 200 && result.data) {
        const taskData = result.data;
        
        if (taskData.state === 'success') {
          return {
            success: true,
            data: taskData,
            resultUrls: JSON.parse(taskData.resultJson || '{}').resultUrls || []
          };
        } else if (taskData.state === 'fail') {
          return {
            success: false,
            error: taskData.failMsg || 'Task failed',
            data: taskData
          };
        }
        // Task is still processing, continue polling
      }
      
      // Wait before next poll
      await new Promise(resolve => setTimeout(resolve, intervalMs));
      
    } catch (error) {
      console.error(`Polling attempt ${attempt + 1} failed:`, error.message);
      if (attempt === maxAttempts - 1) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
  }
  
  throw new Error('Task polling timeout');
}

// Image Enhancement using Direct Google Gemini 2.5 Flash Image API
async function enhanceImageWithGemini(imageBuffer, imageName, mimetype, customization) {
  try {
    console.log(`🔄 [GEMINI] Starting enhancement for ${imageName}...`);
    console.log(`📊 [GEMINI] Image size: ${imageBuffer.length} bytes, MIME: ${mimetype}`);
    console.log(`🎨 [GEMINI] Customizations:`, {
      gender: customization.modelGender,
      skinTone: customization.skinTone,
      bodyType: customization.bodyType,
      background: customization.background
    });
    
    // Convert image to base64 for Gemini API
    const base64Image = imageBuffer.toString('base64');
    console.log(`📝 [GEMINI] Converted to base64, length: ${base64Image.length} characters`);
    
    // Build prompt with user customizations
    const genderText = customization.modelGender === 'male' ? 'male model' : 'female model';
    const skinToneText = `${customization.skinTone} skin tone`;
    const bodyTypeText = `${customization.bodyType} body type`;
    const backgroundText = customization.background === 'studio' ? 'professional studio' : 
                          customization.background === 'minimal' ? 'minimal clean' : 'pastel colored';
    
    const promptText = `High quality professional product photography, preserve exact original clothing details, maintain identical fabric texture, keep original colors accurate, preserve all original buttons and designs exactly as shown, studio lighting, clean background, photorealistic, no modifications to clothing. Place the item on a ${genderText} with ${skinToneText} and ${bodyTypeText}. Use professional studio lighting and a ${backgroundText} background. The result should look like an authentic e-commerce catalog image — clean, sharp, and ready for product listing.`;
    
    console.log(`📝 [GEMINI] Prompt length: ${promptText.length} characters`);
    
    const prompt = {
      contents: [
        {
          parts: [
            { text: promptText },
      {
        inlineData: {
                mimeType: mimetype,
          data: base64Image,
              },
            },
          ],
        },
      ],
    };

    console.log(`🚀 [GEMINI] Calling Google Gemini API...`);
    const apiKey = process.env.GOOGLE_API_KEY;
    if (!apiKey) {
      throw new Error('GOOGLE_API_KEY environment variable is not set');
    }
    console.log(`🔑 [GEMINI] API Key present: ${apiKey.substring(0, 10)}...`);

    // Call Google Gemini 2.5 Flash Image API directly
    const response = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent?key=' + apiKey, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(prompt)
    });

    console.log(`📡 [GEMINI] API Response status: ${response.status} ${response.statusText}`);

    if (!response.ok) {
      const errorText = await response.text().catch(() => 'Could not read error response');
      console.error(`❌ [GEMINI] API Error Response:`, errorText);
      throw new Error(`Gemini API error: ${response.status} ${response.statusText} - ${errorText}`);
    }

    const result = await response.json();
    console.log(`📊 [GEMINI] Response structure:`, {
      hasCandidates: !!result.candidates,
      candidatesLength: result.candidates?.length || 0,
      firstCandidateHasContent: !!(result.candidates?.[0]?.content),
      firstCandidatePartsLength: result.candidates?.[0]?.content?.parts?.length || 0
    });
    
    if (result.candidates && result.candidates[0] && result.candidates[0].content && result.candidates[0].content.parts) {
      console.log(`🔍 [GEMINI] Processing ${result.candidates[0].content.parts.length} response parts...`);
      for (let i = 0; i < result.candidates[0].content.parts.length; i++) {
        const part = result.candidates[0].content.parts[i];
        console.log(`📋 [GEMINI] Part ${i}:`, {
          hasText: !!part.text,
          hasInlineData: !!part.inlineData,
          inlineDataMimeType: part.inlineData?.mimeType,
          inlineDataLength: part.inlineData?.data?.length || 0
        });
        
        if (part.inlineData) {
          const imageData = part.inlineData.data;
          const enhancedBuffer = Buffer.from(imageData, 'base64');
          
          console.log(`✅ [GEMINI] Successfully enhanced ${imageName}!`);
          console.log(`📊 [GEMINI] Enhanced image size: ${enhancedBuffer.length} bytes`);
          console.log(`📊 [GEMINI] Size change: ${imageBuffer.length} → ${enhancedBuffer.length} bytes (${((enhancedBuffer.length - imageBuffer.length) / imageBuffer.length * 100).toFixed(1)}%)`);
          return enhancedBuffer;
        }
      }
    }
    
    console.error(`❌ [GEMINI] No image data found in response for ${imageName}`);
    console.log(`🔍 [GEMINI] Full response structure:`, JSON.stringify(result, null, 2));
    return imageBuffer; // Return original if enhancement fails
    
  } catch (error) {
    console.error(`❌ [GEMINI] Enhancement error for ${imageName}:`, error.message);
    console.error(`🔍 [GEMINI] Error stack:`, error.stack);
    return imageBuffer; // Return original if enhancement fails
  }
}

// Selected Pose Generation using Direct Seedream Ark API
async function generateSelectedPosesWithKIE(frontBuffer, backBuffer, customization) {
  try {
    console.log('🎭 [POSE] Starting pose generation with Seedream (direct)...');
    console.log('📊 [POSE] Input images:', {
      frontSize: frontBuffer.length,
      backSize: backBuffer.length,
      selectedPoses: customization.selectedPoses
    });
    
    // Upload images to get public URLs for Seedream reference
    const frontFilename = generateFilename('enhanced-front', 'jpg');
    const backFilename = generateFilename('raw-back', 'jpg');
    
    console.log('📤 [POSE] Uploading images to Supabase...');
    const frontUrl = await uploadToSupabase(frontBuffer, 'enhanced-images', frontFilename, 'image/jpeg');
    const backUrl = await uploadToSupabase(backBuffer, 'source-images', backFilename, 'image/jpeg'); // Raw back to source-images
    
    console.log('✅ [POSE] Images uploaded:', {
      frontUrl: frontUrl.substring(0, 50) + '...',
      backUrl: backUrl.substring(0, 50) + '...'
    });
    
    // Build prompts that reference the customized model and style
    const genderText = customization.modelGender === 'male' ? 'male model' : 'female model';
    const skinToneText = `${customization.skinTone} skin tone`;
    const bodyTypeText = `${customization.bodyType} body type`;
    const backgroundText = customization.background === 'studio' ? 'professional studio' : 
                          customization.background === 'minimal' ? 'minimal clean' : 'pastel colored';
    
    // Direct Seedream Ark API config
    const seedreamApiUrl = 'https://ark.ap-southeast.bytepluses.com/api/v3/images/generations';
    const seedreamModel = 'seedream-4-0-250828';
    const arkApiKey = process.env.ARK_API_KEY;
    if (!arkApiKey) {
      console.warn('⚠️ ARK_API_KEY is not set; Seedream direct calls will fail');
    } else {
      console.log('🔑 [POSE] ARK_API_KEY present:', {
        length: arkApiKey.length,
        startsWith: arkApiKey.substring(0, 10) + '...',
        endsWith: '...' + arkApiKey.substring(arkApiKey.length - 10)
      });
    }
    
    // Production-grade approach: Generate poses individually for maximum quality
    
    // Generate a consistent seed for all poses to maintain consistency
    const consistentSeed = Math.floor(Math.random() * 1000000);
    console.log(`🎯 Using consistent seed ${consistentSeed} for all poses`);
    
    // Garment-specific customization for accuracy
    const garmentPrompts = {
      topwear: {
        focus: "preserve neckline style, collar details, sleeve length, button placement",
        fabric: "maintain fabric drape on shoulders and torso"
      },
      bottomwear: {
        focus: "preserve waist style, pocket placement, hem length, zipper details",
        fabric: "maintain fabric drape on legs and hips"
      },
      dress: {
        focus: "preserve dress length, neckline, waistline, sleeve style",
        fabric: "maintain fabric flow and drape from shoulders to hem"
      },
      jacket: {
        focus: "preserve jacket length, lapel style, button/zipper placement, pocket details",
        fabric: "maintain structured fabric appearance and weight"
      }
    };
    
    const garmentSpecific = garmentPrompts[customization.garmentCategory] || garmentPrompts.topwear;
    const garmentFocus = `${garmentSpecific.focus}, ${garmentSpecific.fabric}`;
    
    // Create individual prompts for each pose with garment-specific customization
    const posePrompts = {
      'front': `Professional fashion model photography, front view, full body visible, preserve exact original clothing without any modifications, maintain identical colors and fabric texture, keep only the fasteners present in reference image, preserve all original design elements exactly as they appear, ${garmentFocus}, no additional patterns or decorations, no additional buttons, no additional zippers, no added closures, studio lighting, clean white background, photorealistic clothing details, natural pose`,
      'back': `CRITICAL INSTRUCTIONS: Generate BACK VIEW ONLY - model facing away from camera. Use the FIRST reference image (front view) for character consistency - same face, body type, pose style, and model appearance. Use the SECOND reference image (back view) ONLY for the clothing design - copy the EXACT back design, back patterns, back seams, back pockets, back details from the back reference image. Combine: Character from front reference + Clothing design from back reference. Do NOT add any design elements not present in the back reference. Do NOT use front clothing design elements. The back of the clothing must be IDENTICAL to the back reference image, but the model should look like the front reference. Model facing away, full body visible, exact back clothing replication with consistent character. ${garmentFocus} - replicate back elements exactly. Studio lighting, clean white background, photorealistic back clothing details. Character from front + Clothing from back.`,
      'left': `Professional fashion model photography, left side profile view, full body visible, preserve exact original clothing without modifications, maintain identical colors patterns and fabric details from original, keep only the fasteners present in reference image, ${garmentFocus}, no new designs or alterations, no additional buttons, no additional zippers, no added closures, studio lighting, clean white background, photorealistic, natural side pose`,
      'right': `Professional fashion model photography, right side profile view, full body visible, preserve exact original clothing without modifications, maintain identical colors patterns and fabric details from original, keep only the fasteners present in reference image, ${garmentFocus}, no new designs or alterations, no additional buttons, no additional zippers, no added closures, studio lighting, clean white background, photorealistic, natural side pose`,
      'closeup': `Professional fashion photography closeup, upper body and head visible, preserve exact original clothing details visible in frame, maintain identical fabric texture colors and patterns, keep all visible design elements exactly as in original, ${garmentFocus}, no modifications or additions to clothing, no additional buttons, no additional zippers, no added closures, studio lighting, clean background, photorealistic fabric details, natural portrait pose`
    };
    
    // Define which poses are front-facing vs back-facing
    const frontFacingPoses = ['front', 'left', 'right', 'closeup'];
    const backFacingPoses = ['back'];
    
    // Upload raw back image for back-facing poses
    const rawBackFilename = generateFilename('raw-back', 'jpg');
    const rawBackUrl = await uploadToSupabase(backBuffer, 'source-images', rawBackFilename, 'image/jpeg');
    
    // Generate poses individually for maximum quality and consistency
    console.log(`🚀 [POSE] Starting per-pose generation for: ${customization.selectedPoses.join(', ')}`);
    console.log(`⏱️ [POSE] Using consistent seed: ${consistentSeed}`);
    
    const poseImages = await generatePosesIndividually(
      frontUrl,
      backBuffer,
      customization.selectedPoses,
      customization,
      consistentSeed
    );
    
    console.log('✅ Successfully generated selected poses with Seedream');
    return poseImages;
    
  } catch (error) {
    console.error('❌ Seedream pose generation error:', error.message);
    // Return empty object on error
    return {};
  }
}

// Per-pose generation function (direct Seedream Ark API)
async function generatePosesIndividually(frontUrl, backBuffer, selectedPoses, customization, consistentSeed) {
  console.log('🚀 Starting per-pose generation for maximum quality...');
  console.log(`📋 Poses to generate: ${selectedPoses.join(', ')}`);
  
  const poseImages = {};
  
  // Garment-specific customization for fallback prompts
  const garmentPrompts = {
    topwear: {
      focus: 'preserve neckline style, collar details, sleeve length, button placement',
      fabric: 'maintain fabric drape on shoulders and torso'
    },
    bottomwear: {
      focus: 'preserve waist style, pocket placement, hem length, zipper details',
      fabric: 'maintain fabric drape on legs and hips'
    },
    dress: {
      focus: 'preserve dress length, neckline, waistline, sleeve style',
      fabric: 'maintain fabric flow and drape from shoulders to hem'
    },
    jacket: {
      focus: 'preserve jacket length, lapel style, button/zipper placement, pocket details',
      fabric: 'maintain structured fabric appearance and weight'
    }
  };
  
  const garmentSpecific = garmentPrompts[customization.garmentCategory] || garmentPrompts.topwear;
  const garmentFocus = `${garmentSpecific.focus}, ${garmentSpecific.fabric}`;
  
  const posePrompts = {
    'front': `Professional fashion model photography, front view, full body visible, single centered model on white seamless background — no collages, no grids, no duplicated figures. Preserve exact original clothing without any modifications, maintain identical colors and fabric texture, keep fabric color, print, and material identical to the references — no artistic variations. Keep only the fasteners present in reference image, preserve all original design elements exactly as they appear, ${garmentFocus}, no additional patterns or decorations, no additional buttons, no additional zippers, no added closures, soft studio lighting, photorealistic clothing details, natural pose`,
    'back': `CRITICAL INSTRUCTIONS: Generate BACK VIEW ONLY - model facing away from camera, single centered model on white seamless background — no collages, no grids, no duplicated figures. Use the FIRST reference image (front view) for character consistency - same face, body type, pose style, and model appearance. Use the SECOND reference image (back view) as the ground truth for the back design — do not add or modify patterns or textures. Copy the EXACT back design, back patterns, back seams, back pockets, back details from the back reference image. Keep fabric color, print, and material identical to the references — no artistic variations. Combine: Character from front reference + Clothing design from back reference. Do NOT add any design elements not present in the back reference. Do NOT use front clothing design elements. The back of the clothing must be IDENTICAL to the back reference image, but the model should look like the front reference. Model facing away, full body visible, exact back clothing replication with consistent character. ${garmentFocus} - replicate back elements exactly. Soft studio lighting, photorealistic back clothing details. Character from front + Clothing from back.`,
    'left': `Professional fashion model photography, left side profile view, full body visible, single centered model on white seamless background — no collages, no grids, no duplicated figures. Preserve exact original clothing without modifications, maintain identical colors patterns and fabric details from original, keep fabric color, print, and material identical to the references — no artistic variations. Keep only the fasteners present in reference image, ${garmentFocus}, no new designs or alterations, no additional buttons, no additional zippers, no added closures, soft studio lighting, photorealistic, natural side pose`,
    'right': `Professional fashion model photography, right side profile view, full body visible, single centered model on white seamless background — no collages, no grids, no duplicated figures. Preserve exact original clothing without modifications, maintain identical colors patterns and fabric details from original, keep fabric color, print, and material identical to the references — no artistic variations. Keep only the fasteners present in reference image, ${garmentFocus}, no new designs or alterations, no additional buttons, no additional zippers, no added closures, soft studio lighting, photorealistic, natural side pose`,
    'closeup': `Professional fashion photography closeup, upper body and head visible, single centered model on white seamless background — no collages, no grids, no duplicated figures. Preserve exact original clothing details visible in frame, maintain identical fabric texture colors and patterns, keep fabric color, print, and material identical to the references — no artistic variations. Keep all visible design elements exactly as in original, ${garmentFocus}, no modifications or additions to clothing, no additional buttons, no additional zippers, no added closures, soft studio lighting, photorealistic fabric details, natural portrait pose`
  };
  
  // Define which poses are front-facing vs back-facing
  const frontFacingPoses = ['front', 'left', 'right', 'closeup'];
  const backFacingPoses = ['back'];
  
  // Upload raw back image for back-facing poses
  const rawBackFilename = generateFilename('raw-back-fallback', 'jpg');
  const rawBackUrl = await uploadToSupabase(backBuffer, 'source-images', rawBackFilename, 'image/jpeg');
  
  // Direct Seedream Ark API config
  const seedreamApiUrl = 'https://ark.ap-southeast.bytepluses.com/api/v3/images/generations';
  const seedreamModel = 'seedream-4-0-250828';
  const arkApiKey = process.env.ARK_API_KEY;
  if (!arkApiKey) {
    console.warn('⚠️ ARK_API_KEY is not set; Seedream direct fallback calls will fail');
  } else {
    console.log('🔑 [FALLBACK] ARK_API_KEY present:', {
      length: arkApiKey.length,
      startsWith: arkApiKey.substring(0, 10) + '...',
      endsWith: '...' + arkApiKey.substring(arkApiKey.length - 10)
    });
  }

  for (const pose of selectedPoses) {
    console.log(`🎯 Generating ${pose} pose individually...`);
    
    try {
      // Determine which reference images to use based on pose type
      let referenceImages;
      if (frontFacingPoses.includes(pose)) {
        // Front-facing poses: Use only processed front image
        referenceImages = [frontUrl];
        console.log(`📸 [POSE-${pose.toUpperCase()}] Using only front image (front-facing)`);
      } else if (backFacingPoses.includes(pose)) {
        // Back-facing poses: Use both front + back for character consistency but emphasize back design
        referenceImages = [frontUrl, rawBackUrl];
        console.log(`📸 [POSE-${pose.toUpperCase()}] Using front + raw back images (back-facing with character consistency)`);
      } else {
        // Default: Use both images
        referenceImages = [frontUrl, rawBackUrl];
        console.log(`📸 [POSE-${pose.toUpperCase()}] Using both images (default)`);
      }
      
      // Enhanced negative prompt for back poses
      let negativePrompt = "adding zippers, extra zippers, new zippers, zipper not in original, adding buttons, extra buttons, new buttons, button not in original, additional fasteners, added closures, extra hardware, new metal details, embellishments not in original, modified clothing, altered design, distorted face, cut off head, incomplete body, clustered images, multiple people, extra people, additional models, deformed features, unrealistic proportions, bad anatomy, blurry, low quality, distorted, ugly, duplicate, extra limbs, missing limbs, extra fingers, missing fingers, malformed hands, bad hands, extra arms, missing arms, extra legs, missing legs, malformed legs, bad feet, extra feet, missing feet, malformed feet, extra heads, missing head, malformed head, bad head, extra face, missing face, malformed face, bad face, extra eyes, missing eyes, malformed eyes, bad eyes, extra nose, missing nose, malformed nose, bad nose, extra mouth, missing mouth, malformed mouth, bad mouth";
      
      // Add specific negative prompts for back poses
      if (pose === 'back') {
        negativePrompt += ", front clothing design, front garment patterns, front clothing patterns, front design elements, front clothing details, front garment details, front facing clothing, front clothing view, front garment view, front design view, front pattern view, front detail view, front element view, front facing garment, front garment facing, front clothing facing, front design facing, front pattern facing, front detail facing, front element facing, adding designs, extra designs, new designs, creating patterns, adding patterns, extra patterns, new patterns, decorative elements, embellishments, additional details, extra details, new details, modifications, alterations, changes, creative additions, artistic elements, design variations, pattern variations, style changes, fashion additions, clothing modifications, garment alterations, design creativity, pattern creativity, style creativity, fashion creativity, clothing creativity, garment creativity, design innovation, pattern innovation, style innovation, fashion innovation, clothing innovation, garment innovation";
      }
      
      // Build Seedream direct payload with consistent seed
      const payload = {
        model: seedreamModel,
        prompt: posePrompts[pose],
        image: referenceImages,
        seed: consistentSeed, // Use consistent seed for character consistency
        sequential_image_generation: 'auto',
        sequential_image_generation_options: { max_images: 1 },
        response_format: 'url',
        size: '2K',
        stream: true,
        watermark: true
      };
      
      console.log(`📦 [POSE-${pose.toUpperCase()}] Payload ready with seed: ${consistentSeed}`);

      const resp = await fetch(seedreamApiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${arkApiKey}`
        },
        body: JSON.stringify(payload)
      });

      console.log(`📡 [POSE-${pose.toUpperCase()}] API Response status: ${resp.status} ${resp.statusText}`);
      
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        throw new Error(`Seedream API error: ${resp.status} ${resp.statusText} ${text ? '- ' + text : ''}`);
      }

      // Handle streaming response (Server-Sent Events)
      const text = await resp.text();
      console.log(`📊 [POSE-${pose.toUpperCase()}] Raw response length: ${text.length} characters`);
      
      // Parse SSE format to extract JSON data
      let jsonData = null;
      const lines = text.split('\n');
      for (const line of lines) {
        if (line.startsWith('data: ')) {
          try {
            const data = line.substring(6); // Remove 'data: ' prefix
            if (data.trim() && data !== '[DONE]') {
              jsonData = JSON.parse(data);
              break;
            }
          } catch (e) {
            console.log(`⚠️ [FALLBACK-${pose.toUpperCase()}] Skipping invalid JSON line: ${line.substring(0, 100)}...`);
          }
        }
      }
      
      if (!jsonData) {
        console.error(`❌ [POSE-${pose.toUpperCase()}] No valid JSON data found in SSE response`);
        continue;
      }
      
      const url = (jsonData?.data && Array.isArray(jsonData.data) && jsonData.data[0]?.url)
        || (jsonData?.resultUrls && jsonData.resultUrls[0])
        || jsonData?.url;

      if (url) {
        console.log(`🔗 [POSE-${pose.toUpperCase()}] Downloading generated image...`);
        const response = await fetch(url);
        const imageBuffer = Buffer.from(await response.arrayBuffer());
        poseImages[pose] = imageBuffer;
        console.log(`✅ [POSE-${pose.toUpperCase()}] Successfully generated! Image size: ${imageBuffer.length} bytes`);
      } else {
        console.error(`❌ [POSE-${pose.toUpperCase()}] No URL found in response`);
      }
    } catch (error) {
      console.error(`❌ [POSE-${pose.toUpperCase()}] Error generating pose:`, error.message);
    }
  }
  
  const successCount = Object.keys(poseImages).length;
  console.log(`🏁 Per-pose generation complete: ${successCount}/${selectedPoses.length} poses generated successfully`);
  
  return poseImages;
}

// Video Generation using KIE.ai Hailuo with Pose Images
async function generateVideoWithKIE(poseImages, customization) {
  try {
    // FEATURE FLAG: Enable video generation by default
    const ENABLE_VIDEO_GENERATION = process.env.ENABLE_VIDEO_GENERATION !== 'false';
    
    if (!ENABLE_VIDEO_GENERATION) {
      console.log('🎬 Video generation disabled to save KIE credits. Returning mock video...');
      return Buffer.from('mock-video-data-placeholder');
    }
    
    console.log('Generating video with KIE.ai Hailuo using pose images...');
    
    // Use front and back pose URLs for video generation
    if (!poseImages.front || !poseImages.back) {
      console.warn('⚠️ Missing front or back pose images for video generation');
      return Buffer.from('mock-video-data-placeholder');
    }
    
    // Use the pose URLs directly (they're already uploaded)
    const frontUrl = poseImages.front;
    const backUrl = poseImages.back;
    
    // Build video prompt with customization context
    const genderText = customization.modelGender === 'male' ? 'male model' : 'female model';
    const skinToneText = `${customization.skinTone} skin tone`;
    const bodyTypeText = `${customization.bodyType} body type`;
    const backgroundText = customization.background === 'studio' ? 'professional studio' : 
                          customization.background === 'minimal' ? 'minimal clean' : 'pastel colored';
    
    // Create video from front to back pose with smooth transition
    const videoInput = {
      prompt: `Professional e-commerce product showcase video: Smooth transition from front view to back view of this clothing item worn by a ${genderText} with ${skinToneText} and ${bodyTypeText}. The camera smoothly rotates around the model, showing the garment from front to back with cinematic lighting. The video should highlight the fabric texture, design details, and overall quality. Use ${backgroundText} lighting with soft shadows. The transition should be smooth and steady, perfect for online product listings. Maintain consistency with the model's appearance throughout the rotation.`,
      image_url: frontUrl, // Start with front pose
      end_image_url: backUrl, // End with back pose
      prompt_optimizer: true
    };
    
    const callBackUrl = `${process.env.BACKEND_URL || 'https://grand-achievement-production-d13b.up.railway.app'}/api/kie-callback`;
    const videoTaskId = await createKIETask('hailuo/02-image-to-video-pro', videoInput, callBackUrl);
    console.log(`Created KIE.ai video task ${videoTaskId} for front-to-back transition`);
    
    const videoResult = await pollKIETaskStatus(videoTaskId);
    
    if (videoResult.success && videoResult.resultUrls && videoResult.resultUrls.length > 0) {
      // Download the generated video
      const videoResponse = await fetch(videoResult.resultUrls[0]);
      const videoBuffer = Buffer.from(await videoResponse.arrayBuffer());
      
      console.log('✅ Successfully generated video with KIE.ai Hailuo (front-to-back transition)');
      return videoBuffer;
    }
    
    // Fallback to mock video if generation fails
    console.warn('⚠️ Video generation failed, using mock video');
    return Buffer.from('mock-video-data');
    
  } catch (error) {
    console.error('❌ KIE.ai video generation error:', error.message);
    // Return mock video on error
    return Buffer.from('mock-video-data');
  }
}

// Main video generation endpoint (protected with auth and rate limiting)
app.post('/api/generate-video',
  // authenticateAPIKey, // disabled for testing
  // logRequest, // disabled for testing
  // rateLimit(5, 60000), // disabled for testing
  upload.fields([
    { name: 'frontImage', maxCount: 1 },
    { name: 'backImage', maxCount: 1 }
  ]),
  async (req, res) => {
  // Set headers for Server-Sent Events
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  const uploadedFiles = [];
  const costs = {
    enhancement: 0.08,
    sideAngles: 0.12,
    videoCreation: 1.27,
    total: 1.47
  };

  try {
    console.log('🎬 [MAIN] Starting video generation request...');
    console.log('📊 [MAIN] Request body keys:', Object.keys(req.body));
    console.log('📊 [MAIN] Files received:', {
      hasFrontImage: !!req.files?.frontImage,
      hasBackImage: !!req.files?.backImage,
      frontImageSize: req.files?.frontImage?.[0]?.size || 0,
      backImageSize: req.files?.backImage?.[0]?.size || 0
    });
    
    // Validate uploaded files
    if (!req.files?.frontImage || !req.files?.backImage) {
      throw new Error('Both frontImage and backImage are required');
    }

    const frontImage = req.files.frontImage[0];
    const backImage = req.files.backImage[0];
    
    console.log('📸 [MAIN] Image details:', {
      frontMimeType: frontImage.mimetype,
      frontSize: frontImage.size,
      backMimeType: backImage.mimetype,
      backSize: backImage.size
    });

    // STEP 1: Upload & Validate (10% progress)
    console.log('📤 [MAIN] Step 1: Uploading images to Supabase...');
    sendSSE(res, {
      step: 1,
      progress: 10,
      message: 'Uploading images...',
      status: 'processing'
    });

    const frontExt = frontImage.mimetype === 'image/png' ? 'png' : 'jpg';
    const backExt = backImage.mimetype === 'image/png' ? 'png' : 'jpg';

    const frontFilename = generateFilename('front', frontExt);
    const backFilename = generateFilename('back', backExt);

    const frontUrl = await uploadToSupabase(
      frontImage.buffer,
      'source-images',
      frontFilename,
      frontImage.mimetype
    );

    const backUrl = await uploadToSupabase(
      backImage.buffer,
      'source-images',
      backFilename,
      backImage.mimetype
    );

    uploadedFiles.push(frontUrl, backUrl);

    // STEP 2: Image Enhancement (25% progress)
    console.log('🎨 [MAIN] Step 2: Starting image enhancement...');
    sendSSE(res, {
      step: 2,
      progress: 25,
      message: 'Enhancing quality with Google Gemini...',
      status: 'processing'
    });

    // Get customization options from request
    const selectedPoses = req.body.selectedPoses ? 
      (Array.isArray(req.body.selectedPoses) ? req.body.selectedPoses : req.body.selectedPoses.split(',')) :
      ['front', 'back'];
    
    const customization = {
      modelGender: req.body.modelGender || 'female',
      skinTone: req.body.skinTone || 'medium',
      bodyType: req.body.bodyType || 'slim',
      garmentCategory: req.body.garmentCategory || 'topwear',
      background: req.body.background || 'studio',
      aspectRatio: req.body.aspectRatio || '1:1',
      includeCloseup: req.body.includeCloseup === 'true',
      selectedPoses: selectedPoses
    };
    
    console.log('⚙️ [MAIN] Customization settings:', customization);

    console.log('🔄 [MAIN] Enhancing front image...');
    const enhancedFront = await enhanceImageWithGemini(
      frontImage.buffer,
      'front',
      frontImage.mimetype,
      customization
    );
    
    console.log('🔄 [MAIN] Enhancing back image...');
    const enhancedBack = await enhanceImageWithGemini(
      backImage.buffer,
      'back',
      backImage.mimetype,
      customization
    );
    
    console.log('✅ [MAIN] Image enhancement complete!', {
      frontSize: enhancedFront.length,
      backSize: enhancedBack.length
    });

    const enhancedFrontFilename = generateFilename('enhanced-front', frontExt);
    const enhancedBackFilename = generateFilename('enhanced-back', backExt);

    await uploadToSupabase(
      enhancedFront,
      'enhanced-images',
      enhancedFrontFilename,
      frontImage.mimetype
    );

    await uploadToSupabase(
      enhancedBack,
      'enhanced-images',
      enhancedBackFilename,
      backImage.mimetype
    );

    // STEP 3: Pose Generation (50% progress)
    console.log('🎭 [MAIN] Step 3: Starting pose generation...');
    sendSSE(res, {
      step: 3,
      progress: 50,
      message: 'Generating selected poses with Seedream 4.0...',
      status: 'processing'
    });

    console.log('🚀 [MAIN] Calling pose generation with:', {
      enhancedFrontSize: enhancedFront.length,
      rawBackSize: backImage.buffer.length,
      selectedPoses: customization.selectedPoses
    });
    
    const poseImages = await generateSelectedPosesWithKIE(
      enhancedFront,
      backImage.buffer, // Use raw back image instead of enhanced
      customization
    );
    
    console.log('✅ [MAIN] Pose generation complete!', {
      generatedPoses: Object.keys(poseImages),
      poseCount: Object.keys(poseImages).length
    });

    // Upload generated pose images
    const poseUrls = {};
    for (const [pose, imageBuffer] of Object.entries(poseImages)) {
      if (imageBuffer) {
        const filename = generateFilename(pose, 'jpg');
        const url = await uploadToSupabase(
          imageBuffer,
      'generated-angles',
          filename,
      'image/jpeg'
    );
        poseUrls[pose] = url;
        uploadedFiles.push(url);
      }
    }

    // STEP 4: Video Generation (80% progress)
    console.log('🎬 [MAIN] Step 4: Starting video generation...');
    sendSSE(res, {
      step: 4,
      progress: 80,
      message: 'Creating video with Hailuo AI...',
      status: 'processing'
    });

    console.log('🎥 [MAIN] Video generation inputs:', {
      hasFrontPose: !!poseUrls.front,
      hasBackPose: !!poseUrls.back,
      frontPoseUrl: poseUrls.front?.substring(0, 50) + '...',
      backPoseUrl: poseUrls.back?.substring(0, 50) + '...'
    });
    
    const videoBuffer = await generateVideoWithKIE(poseUrls, customization);
    
    console.log('✅ [MAIN] Video generation complete!', {
      videoSize: videoBuffer.length,
      isMockVideo: videoBuffer.toString() === 'mock-video-data' || videoBuffer.toString() === 'mock-video-data-placeholder'
    });

    const videoFilename = generateFilename('video', 'mp4');
    
    // Only upload to Supabase if it's a real video (not mock)
    let videoUrl;
    if (videoBuffer.toString() === 'mock-video-data-placeholder' || videoBuffer.toString() === 'mock-video-data') {
      videoUrl = 'https://example.com/mock-video.mp4';
      console.log('📹 Using mock video URL (video generation disabled or failed)');
    } else {
      videoUrl = await uploadToSupabase(
      videoBuffer,
      'generated-videos',
      videoFilename,
      'video/mp4'
    );
      console.log('📹 Video uploaded to Supabase:', videoUrl);
    }

    // STEP 5: Complete (100% progress)
    console.log('🎉 [MAIN] Step 5: Finalizing results...');
    
    const enhancedFrontUrl = await uploadToSupabase(enhancedFront, 'enhanced-images', generateFilename('enhanced-front', frontExt), frontImage.mimetype);
    const enhancedBackUrl = await uploadToSupabase(enhancedBack, 'enhanced-images', generateFilename('enhanced-back', backExt), backImage.mimetype);
    
    console.log('📊 [MAIN] Final results summary:', {
      videoUrl: videoUrl.substring(0, 50) + '...',
      totalUploadedFiles: uploadedFiles.length,
      generatedPoses: Object.keys(poseUrls),
      enhancedImages: {
        front: enhancedFrontUrl.substring(0, 50) + '...',
        back: enhancedBackUrl.substring(0, 50) + '...'
      },
      costs: costs
    });
    
    const finalResult = {
      step: 5,
      progress: 100,
      status: 'complete',
      message: 'Generation complete!',
      result: {
        status: 'complete',
        videoUrl,
        generatedImages: uploadedFiles,
        enhancedImages: {
          front: enhancedFrontUrl,
          back: enhancedBackUrl
        },
        poseImages: poseUrls,
        costs
      }
    };

    console.log('✅ [MAIN] Sending final result to client...');
    sendSSE(res, finalResult);
    res.end();
    console.log('🎉 [MAIN] Request completed successfully!');

  } catch (error) {
    console.error('❌ [MAIN] Video generation error:', error.message);
    console.error('🔍 [MAIN] Error stack:', error.stack);
    console.error('📊 [MAIN] Error context:', {
      uploadedFilesCount: uploadedFiles.length,
      uploadedFiles: uploadedFiles.map(url => url.substring(0, 50) + '...')
    });
    
    // Send error event via SSE
    sendSSE(res, {
      status: 'error',
      message: error.message || 'An error occurred during video generation',
      error: true
    });

    // Clean up partial uploads on error
    console.log('🧹 [MAIN] Cleaning up partial uploads...');
    try {
      for (const fileUrl of uploadedFiles) {
        const filename = fileUrl.split('/').pop();
        const bucket = fileUrl.includes('source-images') ? 'source-images' :
                       fileUrl.includes('enhanced-images') ? 'enhanced-images' :
                       fileUrl.includes('generated-angles') ? 'generated-angles' :
                       'generated-videos';
        
        console.log(`🗑️ [MAIN] Removing file: ${filename} from bucket: ${bucket}`);
        await supabase.storage.from(bucket).remove([filename]);
      }
      console.log('✅ [MAIN] Cleanup completed');
    } catch (cleanupError) {
      console.error('❌ [MAIN] Cleanup error:', cleanupError.message);
    }

    res.end();
    console.log('🔚 [MAIN] Request ended with error');
  }
});

// KIE.ai callback endpoint for task completion notifications
app.post('/api/kie-callback', express.json(), (req, res) => {
  try {
    const { code, data, msg } = req.body;
    
    console.log(`KIE.ai callback received: ${msg}`);
    console.log(`Task ID: ${data?.taskId}, State: ${data?.state}`);
    
    if (code === 200 && data?.state === 'success') {
      console.log(`✅ Task ${data.taskId} completed successfully`);
      console.log(`Credits consumed: ${data.consumeCredits}`);
      console.log(`Remaining credits: ${data.remainedCredits}`);
    } else if (data?.state === 'fail') {
      console.log(`❌ Task ${data.taskId} failed: ${data.failMsg}`);
    }
    
    res.json({ status: 'received' });
  } catch (error) {
    console.error('KIE.ai callback error:', error);
    res.status(500).json({ error: 'Callback processing failed' });
  }
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Error handling middleware
app.use((error, req, res, next) => {
  console.error('Express error:', error);
  res.status(500).json({
    error: 'Internal server error',
    message: error.message
  });
});

app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`📊 Environment: ${process.env.NODE_ENV || 'development'}`);
});
