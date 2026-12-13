import express from 'express';
import cors from 'cors';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({ storage: multer.memoryStorage() });
const ai = new GoogleGenAI(); // Lê GEMINI_API_KEY automaticamente das variáveis de ambiente do Cloud Run

// ============================================================================
// BANCO EM MEMÓRIA INICIAL (Pronto para migrar para Firestore / Cloud SQL)
// ============================================================================
let db = {
  config: {
    nomeNegocio: 'Consultório & Estúdio Pro',
    telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
    telegramChatIdDono: process.env.TELEGRAM_CHAT_ID || '',
    tabelaPrecos: [
      { servico: 'Limpeza / Profilaxia', valor: 180, descontoMaxPercent: 10 },
      { servico: 'Restauração', valor: 250, descontoMaxPercent: 15 },
      { servico: 'Avaliação / Retorno', valor: 0, descontoMaxPercent: 0 },
      { servico: 'Clareamento', valor: 800, descontoMaxPercent: 10 },
    ],
  },
  contatosVip: [
    { id: 1, nome: 'Esposa (Camila)', telefone: '5517999991111', lerEmVozAlta: true },
    { id: 2, nome: 'Filho (Lucas)', telefone: '5517999992222', lerEmVozAlta: true },
  ],
  compromissos: [
    {
      id: 101,
      cliente: 'Dona Maria',
      telefone: '5517988881111',
      servico: 'Limpeza / Profilaxia',
      dataHora: 'Hoje, 14:00',
      valor: 180.0,
      fiado: true,
      imagemBase64: null,
      avisoEnviado: false,
    },
    {
      id: 102,
      cliente: 'Carlos Silva',
      telefone: '5517988882222',
      servico: 'Restauração',
      dataHora: 'Hoje, 15:30',
      valor: 250.0,
      fiado: false,
      imagemBase64: null,
      avisoEnviado: true,
    },
  ],
  acaoPendenteConfirmacao: null,
  alertasVipRecentes: [],
};

// ============================================================================
// FERRAMENTAS DO AGENTE IA (FUNCTION CALLING GEMINI)
// ============================================================================
const ferramentasAgente = [
  {
    name: 'criar_agendamento',
    description: 'Cria um novo agendamento na agenda e registra se é fiado ou pago.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        cliente: { type: Type.STRING },
        telefone: { type: Type.STRING, description: 'Telefone com DDD se informado, senão vazio' },
        servico: { type: Type.STRING },
        dataHora: { type: Type.STRING },
        valor: { type: Type.NUMBER },
        fiado: { type: Type.BOOLEAN },
      },
      required: ['cliente', 'servico', 'dataHora', 'valor', 'fiado'],
    },
  },
  {
    name: 'preparar_imprevisto',
    description: 'Identifica pacientes afetados por um atraso ou saída brusca e prepara pedido de desculpas e remarcação.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        motivo: { type: Type.STRING },
        periodoAfetado: { type: Type.STRING, description: 'Ex: hoje à tarde, todos de hoje, próximas 2 horas' },
        novaSugestao: { type: Type.STRING, description: 'Ex: amanhã no mesmo horário ou sexta à tarde' },
      },
      required: ['motivo', 'periodoAfetado', 'novaSugestao'],
    },
  },
  {
    name: 'confirmar_acao_pendente',
    description: 'Executa o envio das mensagens no WhatsApp quando o profissional autoriza dizendo "pode", "sim", "manda", "confirma".',
    parameters: {
      type: Type.OBJECT,
      properties: {
        autorizado: { type: Type.BOOLEAN },
      },
      required: ['autorizado'],
    },
  },
];

function montarPromptSistema() {
  const precosTexto = db.config.tabelaPrecos
    .map((p) => `- ${p.servico}: R$ ${p.valor} (desconto máx: ${p.descontoMaxPercent}%)`)
    .join('\n');

  const agendaTexto = db.compromissos
    .map((c) => `- [ID ${c.id}] ${c.cliente} (${c.telefone || 'sem tel'}) | ${c.servico} | ${c.dataHora} | R$ ${c.valor} | ${c.fiado ? 'FIADO' : 'PAGO'}`)
    .join('\n');

  return `Você é a secretária executiva autônoma de ${db.config.nomeNegocio}.
O profissional trabalha com as mãos ocupadas. Responda em no máximo 2 frases curtas, diretas e naturais para leitura em voz alta.

TABELA DE PREÇOS E DESCONTOS PERMITIDOS:
${precosTexto}

AGENDA ATUAL:
${agendaTexto || 'Nenhum compromisso cadastrado.'}

AÇÃO AGUARDANDO AUTORIZAÇÃO DO PROFISSIONAL:
${db.acaoPendenteConfirmacao ? JSON.stringify(db.acaoPendenteConfirmacao) : 'Nenhuma.'}

REGRAS:
1. Ao criar agendamento ou fiado, chame 'criar_agendamento' e pergunte no final: "Posso enviar a confirmação para o cliente?"
2. Se o profissional relatar atraso, saída brusca ou imprevisto, chame 'preparar_imprevisto' e pergunte se pode avisar os afetados.
3. Se houver ação aguardando autorização e o profissional disser "pode", "sim", "manda" ou "ok", chame 'confirmar_acao_pendente'.`;
}

// ============================================================================
// FUNÇÃO AUXILIAR: NOTIFICAR VIA TELEGRAM WORKER
// ============================================================================
async function enviarTelegramWorker(texto, botaoUrl = null, textoBotao = '') {
  const { telegramBotToken, telegramChatIdDono } = db.config;
  if (!telegramBotToken || !telegramChatIdDono) return;

  const payload = {
    chat_id: telegramChatIdDono,
    text: texto,
    parse_mode: 'Markdown',
  };

  if (botaoUrl) {
    payload.reply_markup = {
      inline_keyboard: [[{ text: textoBotao, url: botaoUrl }]],
    };
  }

  try {
    await fetch(`https://api.telegram.org/bot${telegramBotToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error('Erro ao enviar para Telegram Worker:', err.message);
  }
}

// ============================================================================
// ROTAS DA API
// ============================================================================

// 1. Carregar estado completo do app
app.get('/api/estado', (req, res) => {
  res.json(db);
});

// 2. Processar comando de voz ou texto do profissional (Mãos-Livres)
app.post('/api/comando-ia', upload.single('audio'), async (req, res) => {
  try {
    const parts = [];
    if (req.file) {
      parts.push({
        inlineData: {
          mimeType: req.file.mimetype || 'audio/webm',
          data: req.file.buffer.toString('base64'),
        },
      });
      parts.push({ text: 'Ouça o comando do profissional e execute a ação necessária.' });
    } else if (req.body.texto) {
      parts.push({ text: req.body.texto });
    } else {
      return res.status(400).json({ erro: 'Envie áudio ou texto.' });
    }

    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: [{ role: 'user', parts }],
      config: {
        systemInstruction: montarPromptSistema(),
        tools: [{ functionDeclarations: ferramentasAgente }],
      },
    });

    let falaResposta = response.text || '';

    if (response.functionCalls && response.functionCalls.length > 0) {
      const call = response.functionCalls[0];

      if (call.name === 'criar_agendamento') {
        const novo = {
          id: Date.now(),
          cliente: call.args.cliente,
          telefone: call.args.telefone || '',
          servico: call.args.servico,
          dataHora: call.args.dataHora,
          valor: Number(call.args.valor) || 0,
          fiado: Boolean(call.args.fiado),
          imagemBase64: null,
          avisoEnviado: false,
        };
        db.compromissos.unshift(novo);
        db.acaoPendenteConfirmacao = {
          tipo: 'confirmacao_individual',
          compromissoId: novo.id,
          cliente: novo.cliente,
          mensagem: `Olá ${novo.cliente}! Seu horário para ${novo.servico} ficou agendado para ${novo.dataHora} (R$ ${novo.valor.toFixed(2)}).`,
        };

        falaResposta = `Anotado: ${novo.cliente}, ${novo.servico}, ${novo.dataHora}, R$ ${novo.valor.toFixed(2)}${novo.fiado ? ' no fiado' : ''}. Posso enviar a confirmação?`;

        const linkZap = novo.telefone
          ? `https://wa.me/${novo.telefone}?text=${encodeURIComponent(db.acaoPendenteConfirmacao.mensagem)}`
          : null;
        await enviarTelegramWorker(`✅ *Novo Agendamento*\n👤 ${novo.cliente}\n🛠️ ${novo.servico}\n📅 ${novo.dataHora}\n💰 R$ ${novo.valor.toFixed(2)}`, linkZap, '📲 Enviar no WhatsApp');
      }

      if (call.name === 'preparar_imprevisto') {
        const afetados = db.compromissos.filter((c) => !c.avisoEnviado);
        db.acaoPendenteConfirmacao = {
          tipo: 'lote_imprevisto',
          motivo: call.args.motivo,
          novaSugestao: call.args.novaSugestao,
          clientes: afetados.map((c) => c.cliente),
        };
        falaResposta = `Identifiquei ${afetados.length} clientes na fila (${afetados.map((c) => c.cliente).join(', ')}). Posso enviar pedido de desculpas e sugerir ${call.args.novaSugestao}?`;
      }

      if (call.name === 'confirmar_acao_pendente') {
        if (call.args.autorizado && db.acaoPendenteConfirmacao) {
          if (db.acaoPendenteConfirmacao.tipo === 'confirmacao_individual') {
            const item = db.compromissos.find((c) => c.id === db.acaoPendenteConfirmacao.compromissoId);
            if (item) item.avisoEnviado = true;
            falaResposta = `Confirmado! Aviso enviado para ${db.acaoPendenteConfirmacao.cliente}.`;
          } else if (db.acaoPendenteConfirmacao.tipo === 'lote_imprevisto') {
            db.compromissos.forEach((c) => (c.avisoEnviado = true));
            falaResposta = `Feito! Já acionei os clientes afetados para remarcar.`;
          }
          await enviarTelegramWorker(`🚀 *Ação Executada pela IA:*\n${falaResposta}`);
          db.acaoPendenteConfirmacao = null;
        } else {
          db.acaoPendenteConfirmacao = null;
          falaResposta = 'Tudo bem, cancelei o envio.';
        }
      }
    }

    res.json({ falaResposta, estado: db });
  } catch (error) {
    console.error(error);
    res.status(500).json({ erro: 'Erro ao processar comando de IA', detalhes: error.message });
  }
});

// 3. Anexar imagem (comprovante ou registro de procedimento)
app.post('/api/compromisso/:id/imagem', (req, res) => {
  const id = Number(req.params.id);
  const { imagemBase64 } = req.body;
  const item = db.compromissos.find((c) => c.id === id);
  if (!item) return res.status(404).json({ erro: 'Não encontrado' });
  item.imagemBase64 = imagemBase64;
  res.json({ sucesso: true, estado: db });
});

// 4. Quitar fiado
app.post('/api/compromisso/:id/quitar', (req, res) => {
  const id = Number(req.params.id);
  const item = db.compromissos.find((c) => c.id === id);
  if (!item) return res.status(404).json({ erro: 'Não encontrado' });
  item.fiado = false;
  res.json({ sucesso: true, estado: db });
});

// 5. Configurar Telegram Worker + Modo Família (VIP)
app.post('/api/config', async (req, res) => {
  const { telegramBotToken, telegramChatIdDono, contatosVip } = req.body;
  if (telegramBotToken !== undefined) db.config.telegramBotToken = telegramBotToken;
  if (telegramChatIdDono !== undefined) db.config.telegramChatIdDono = telegramChatIdDono;
  if (contatosVip !== undefined) db.contatosVip = contatosVip;

  res.json({ sucesso: true, estado: db });
});

// 6. Webhook de Entrada (Simula chegada de mensagem WhatsApp com Filtro VIP)
app.post('/api/webhook/whatsapp-entrada', async (req, res) => {
  const { telefone, nome, mensagem } = req.body;
  const vip = db.contatosVip.find((v) => v.telefone === telefone);

  if (vip) {
    const alerta = {
      id: Date.now(),
      remetente: vip.nome,
      mensagem,
      lerEmVozAlta: vip.lerEmVozAlta,
      horario: new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }),
    };
    db.alertasVipRecentes.unshift(alerta);
    await enviarTelegramWorker(`🚨 *MODO FAMÍLIA / VIP*\nDe: *${vip.nome}*\nMensagem: "${mensagem}"`);
    return res.json({ tipo: 'VIP_LIBERADO', alerta });
  }

  // Se não for VIP, a IA responde comercialmente
  const response = await ai.models.generateContent({
    model: 'gemini-2.5-flash',
    contents: `Um cliente (${nome || telefone}) mandou no WhatsApp: "${mensagem}". Responda educadamente como secretária virtual informando valores/horários conforme suas regras.`,
    config: { systemInstruction: montarPromptSistema() },
  });

  res.json({ tipo: 'ATENDIMENTO_IA', respostaCliente: response.text });
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`Servidor rodando na porta ${PORT}`));