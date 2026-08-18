require('dotenv').config();
const express = require('express');
const axios = require('axios');
const path = require('path');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
const port = process.env.PORT || 3000;

// Configurar Express
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Inicializar Gemini
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// Variables de estado
let isRunning = false;
let killSwitch = false;
let sseClients = [];
let logsHistory = [];
let currentProspects = [];

// Función auxiliar para enviar eventos SSE
function sendEventToClients(data) {
    // Guardar en el historial
    // Solo guardamos un máximo de logs para no saturar la memoria si la campaña es gigante (ej. 1000 logs)
    if (logsHistory.length > 1000) logsHistory.shift();
    logsHistory.push(data);

    const message = `data: ${JSON.stringify(data)}\n\n`;
    sseClients.forEach(client => client.res.write(message));
    console.log(data.message); // También lo imprimimos en la consola del server
}

// Endpoint para recuperar el estado (prospectos, logs, status)
app.get('/state', (req, res) => {
    res.json({
        isRunning,
        logs: logsHistory,
        prospects: currentProspects
    });
});

// Generar mensaje con Gemini
async function generateMessage(nombreTienda, nicho) {
    const modelos = [
        "gemini-3.5-flash-lite",
        "gemini-3.1-flash-lite",
        "gemini-3.5-flash",
        "gemini-3.6-flash",
        "gemini-2.5-flash-lite",
        "gemini-2.5-flash"
    ];
    
    const prompt = `Genera un único mensaje muy corto para la tienda ${nombreTienda}, que vende ${nicho}. El concepto obligatorio es decir que viste su anuncio y querías comentarles algo rápido. Ejemplo de estilo: 'Hola, vi sus anuncios y quería comentarles algo'. IMPORTANTE: NO preguntes por sus productos ni finjas ser un cliente. NO te despidas diciendo "pasaba a saludar" ni deseando "mucho éxito". Debes sonar como alguien que tiene un tema del que hablarles, dejando intriga para que respondan. Sé extremadamente natural, directo, varía el saludo y no uses comillas. Devuelve solo el mensaje.`;

    for (const modelName of modelos) {
        try {
            const model = genAI.getGenerativeModel({ model: modelName });
            const result = await model.generateContent(prompt);
            const response = await result.response;
            return response.text().trim();
        } catch (error) {
            console.warn(`El modelo ${modelName} falló:`, error.message);
            sendEventToClients({ type: 'info', message: `⚠️ Modelo ${modelName} falló. Intentando el siguiente...` });
            // El ciclo continúa y prueba el siguiente modelo
        }
    }

    console.error("Todos los modelos de Gemini fallaron.");
    throw new Error("No se pudo generar el mensaje tras intentar con todos los modelos disponibles.");
}

// Enviar mensaje con Evolution API
async function sendWhatsAppMessage(numero, mensaje) {
    const url = `${process.env.EVOLUTION_API_URL}/message/sendText/${process.env.INSTANCE_NAME}`;
    const headers = {
        'apikey': process.env.EVOLUTION_API_KEY,
        'Content-Type': 'application/json'
    };
    const body = {
        number: numero,
        text: mensaje
    };

    try {
        const response = await axios.post(url, body, { headers });
        return response.data;
    } catch (error) {
        console.error(`Error enviando a ${numero}:`, error.message);
        throw error;
    }
}

let sleepTimeoutResolve = null;

// Función auxiliar para delay aleatorio
function sleepRandom() {
    let min, max;
    if (process.env.MODO_PRUEBA === 'true') {
        min = 10000; // 10 segundos
        max = 20000; // 20 segundos
    } else {
        min = 300000; // 5 minutos en ms
        max = 720000; // 12 minutos en ms
    }
    
    const randomMs = Math.floor(Math.random() * (max - min + 1)) + min;
    const minutos = Math.floor(randomMs / 60000);
    const segundos = Math.floor((randomMs % 60000) / 1000);
    
    let tiempoTexto = "";
    if (minutos > 0) tiempoTexto += `${minutos} minutos y `;
    tiempoTexto += `${segundos} segundos`;

    sendEventToClients({ type: 'log', message: `Esperando ${tiempoTexto} para el siguiente envío...` });
    
    return new Promise(resolve => {
        sleepTimeoutResolve = resolve;
        setTimeout(() => {
            sleepTimeoutResolve = null;
            resolve();
        }, randomMs);
    });
}

// Endpoint SSE
app.get('/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const clientId = Date.now();
    const newClient = { id: clientId, res };
    sseClients.push(newClient);

    req.on('close', () => {
        sseClients = sseClients.filter(client => client.id !== clientId);
    });
});

// Endpoint Ping Anti-Sleep
app.get('/ping', (req, res) => {
    res.status(200).send('OK');
});

// Endpoint Status Evolution API
app.get('/status', async (req, res) => {
    try {
        const url = `${process.env.EVOLUTION_API_URL}/instance/connectionState/${process.env.INSTANCE_NAME}`;
        const headers = { 'apikey': process.env.EVOLUTION_API_KEY };
        const response = await axios.get(url, { headers });
        
        // Verifica el estado según la estructura de la respuesta de Evolution API (suele ser state: 'open')
        const state = response.data?.instance?.state || response.data?.state || 'unknown';
        if (state === 'open') {
            res.json({ connected: true, state });
        } else {
            res.json({ connected: false, state });
        }
    } catch (error) {
        res.status(500).json({ connected: false, error: error.message });
    }
});

// --- ADMIN ENDPOINTS (Para gestionar la instancia de Evolution API sin Velion) ---
app.post('/api/admin/create-instance', async (req, res) => {
    try {
        const newInstanceName = 'bot_prospeccion_' + Date.now();
        const url = `${process.env.EVOLUTION_API_URL}/instance/create`;
        const headers = { 
            'apikey': process.env.EVOLUTION_API_KEY,
            'Content-Type': 'application/json'
        };
        const body = {
            instanceName: newInstanceName,
            qrcode: true,
            integration: "WHATSAPP-BAILEYS"
        };
        
        // Crear instancia
        await axios.post(url, body, { headers });
        
        res.json({ success: true, instanceName: newInstanceName });
    } catch (error) {
        res.status(500).json({ success: false, error: error.response?.data || error.message });
    }
});

app.get('/api/admin/connect/:instance', async (req, res) => {
    try {
        const url = `${process.env.EVOLUTION_API_URL}/instance/connect/${req.params.instance}`;
        const headers = { 'apikey': process.env.EVOLUTION_API_KEY };
        const response = await axios.get(url, { headers });
        res.json({ success: true, base64: response.data?.base64 });
    } catch (error) {
        res.status(500).json({ success: false, error: error.response?.data || error.message });
    }
});
// -------------------------------------------------------------------------------

// Endpoint Kill Switch
app.post('/stop', (req, res) => {
    killSwitch = true;
    isRunning = false; // Permitir reiniciar la campaña inmediatamente
    if (sleepTimeoutResolve) {
        sleepTimeoutResolve(); // Despertar inmediatamente si estaba durmiendo
        sleepTimeoutResolve = null;
    }
    sendEventToClients({ type: 'error', message: '¡EMERGENCIA! Kill Switch activado. Deteniendo la campaña en curso.' });
    res.json({ message: 'Kill switch activado' });
});

// Endpoint Start Campaign
app.post('/start', async (req, res) => {
    const { prospects } = req.body;
    
    if (!prospects || !Array.isArray(prospects) || prospects.length === 0) {
        return res.status(400).json({ error: 'Debes enviar un array de prospectos válido.' });
    }

    if (isRunning) {
        return res.status(400).json({ error: 'Ya hay una campaña en ejecución.' });
    }

    isRunning = true;
    killSwitch = false;
    currentProspects = prospects;
    logsHistory = []; // Resetear historial
    res.json({ message: 'Campaña iniciada con éxito.' });
    
    sendEventToClients({ type: 'success', message: `🚀 Campaña iniciada. Total de prospectos: ${prospects.length}` });

    for (const [index, prospect] of prospects.entries()) {
        if (killSwitch) {
            sendEventToClients({ type: 'error', message: '🛑 Ejecución abortada por Kill Switch.' });
            break;
        }

        const { telefono, nombreTienda, nicho } = prospect;
        sendEventToClients({ type: 'log', message: `--------------------------------------------------` });
        sendEventToClients({ type: 'log', message: `⏳ Procesando [${index + 1}/${prospects.length}]: ${nombreTienda} (${telefono})` });

        try {
            // 1. Generar mensaje con IA
            sendEventToClients({ type: 'log', message: `🧠 Generando mensaje con Gemini...` });
            const mensajeGenerado = await generateMessage(nombreTienda, nicho);
            sendEventToClients({ type: 'log', message: `📝 Mensaje: "${mensajeGenerado}"` });

            if (killSwitch) { break; } // Check extra

            // 2. Enviar con Evolution API
            sendEventToClients({ type: 'log', message: `📤 Enviando WhatsApp a ${telefono}...` });
            await sendWhatsAppMessage(telefono, mensajeGenerado);
            sendEventToClients({ type: 'success', message: `✅ Mensaje enviado exitosamente a ${telefono}.` });

        } catch (error) {
            sendEventToClients({ type: 'error', message: `❌ Error procesando a ${nombreTienda}: ${error.message}` });
        }

        // 3. Delay aleatorio si no es el último prospecto
        if (index < prospects.length - 1 && !killSwitch) {
            await sleepRandom();
        }
    }

    if (!killSwitch) {
        sendEventToClients({ type: 'success', message: '🎉 Campaña finalizada. Todos los prospectos procesados.' });
    }
    isRunning = false;
});

app.listen(port, () => {
    console.log(`Servidor escuchando en http://localhost:${port}`);
});
