const express = require("express");
const axios = require("axios");
const app = express();
app.use(express.json());

const {
  VERIFY_TOKEN,
  WHATSAPP_TOKEN,
  PHONE_NUMBER_ID,
  ANTHROPIC_API_KEY,
  VETOR_API_KEY,
} = process.env;

// ─── Verificação do webhook pela Meta ───────────────────────────────────────
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token === VERIFY_TOKEN) {
    console.log("Webhook verificado!");
    res.status(200).send(challenge);
  } else {
    res.sendStatus(403);
  }
});

// ─── Receber mensagens do WhatsApp ──────────────────────────────────────────
app.post("/webhook", async (req, res) => {
  res.sendStatus(200); // responde rápido para a Meta não reenviar

  try {
    const entry = req.body?.entry?.[0];
    const changes = entry?.changes?.[0];
    const message = changes?.value?.messages?.[0];
    if (!message || message.type !== "text") return;

    const from = message.from; // número do cliente
    const text = message.text.body;
    console.log(`Mensagem de ${from}: ${text}`);

    // ── 1. Pede ao Claude para extrair os dados do pedido ──────────────────
    const claudeResp = await axios.post(
      "https://api.anthropic.com/v1/messages",
      {
        model: "claude-sonnet-4-6",
        max_tokens: 1000,
        system: `Você é um assistente de farmácia. Extraia os dados do pedido da mensagem do cliente e retorne APENAS um JSON válido no formato:
{
  "cliente_nome": "",
  "produto": "",
  "quantidade": 1,
  "observacao": ""
}
Se não conseguir identificar o produto, retorne { "erro": "produto não identificado" }.`,
        messages: [{ role: "user", content: text }],
      },
      {
        headers: {
          "x-api-key": ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        },
      }
    );

    const claudeText = claudeResp.data.content[0].text;
    let pedidoData;
    try {
      pedidoData = JSON.parse(claudeText.replace(/```json|```/g, "").trim());
    } catch {
      await enviarWhatsApp(from, "Desculpe, não consegui entender o pedido. Pode descrever novamente?");
      return;
    }

    if (pedidoData.erro) {
      await enviarWhatsApp(from, `Não identifiquei o produto. Pode informar o nome exato?`);
      return;
    }

    // ── 2. Busca o produto na API do Vetor ────────────────────────────────
    const prodResp = await axios.get(
      `https://integracao.zetti.dev/api/ecommerce/produtos/consulta?$filter=contains(descricao,'${encodeURIComponent(pedidoData.produto)}')&$top=1`,
      { headers: { Authorization: `ApiKey ${VETOR_API_KEY}` } }
    );

    const produto = prodResp.data?.data?.[0];
    if (!produto) {
      await enviarWhatsApp(from, `Produto "${pedidoData.produto}" não encontrado no estoque. Deseja outro produto?`);
      return;
    }

    // ── 3. Registra o orçamento na API do Vetor ───────────────────────────
    const nrPedido = `WPP-${Date.now()}`;
    const vlrUnit = produto.vlrOferta || produto.vlrTabela;
    const qtd = pedidoData.quantidade || 1;
    const vlrTotal = vlrUnit * qtd;

    const orcamento = {
      cdFilial: 1,
      nrPedido,
      dtEmissao: new Date().toISOString(),
      cliente: {
        nome: pedidoData.cliente_nome || "Cliente WhatsApp",
        telefone: from,
      },
      vlrProdutos: vlrTotal,
      vlrDescontos: 0,
      vlrFrete: 0,
      vlrTotal,
      observacao: pedidoData.observacao || `Pedido via WhatsApp`,
      retirar: false,
      itens: [
        {
          cdProduto: produto.cdProduto,
          nomeProduto: produto.descricao,
          quantidade: qtd,
          vlrUnitario: vlrUnit,
          vlrDesconto: 0,
          vlrTotal,
        },
      ],
      statusPedido: "PagamentoNaEntrega",
      pagamentos: [
        {
          formaPagamento: "Dinheiro",
          valor: vlrTotal,
          qtdParcelas: 1,
        },
      ],
    };

    const vetorResp = await axios.post(
      "https://integracao.zetti.dev/api/ecommerce/pedidos",
      orcamento,
      { headers: { Authorization: `ApiKey ${VETOR_API_KEY}`, "Content-Type": "application/json" } }
    );

    const cdOrcamento = vetorResp.data?.data?.cdOrcamento;

    // ── 4. Confirma para o cliente no WhatsApp ────────────────────────────
    const msg =
      `✅ *Orçamento registrado!*\n\n` +
      `🔢 Nº do orçamento: *${cdOrcamento}*\n` +
      `💊 Produto: ${produto.descricao}\n` +
      `🔢 Qtd: ${qtd}\n` +
      `💰 Valor unit.: R$ ${vlrUnit.toFixed(2).replace(".", ",")}\n` +
      `💵 Total: R$ ${vlrTotal.toFixed(2).replace(".", ",")}\n\n` +
      `Em breve entraremos em contato. Obrigado! 🙏`;

    await enviarWhatsApp(from, msg);
    console.log(`Orçamento ${cdOrcamento} registrado para ${from}`);
  } catch (err) {
    console.error("Erro:", err.response?.data || err.message);
  }
});

// ─── Enviar mensagem pelo WhatsApp ──────────────────────────────────────────
async function enviarWhatsApp(to, text) {
  await axios.post(
    `https://graph.facebook.com/v20.0/${PHONE_NUMBER_ID}/messages`,
    {
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: { body: text },
    },
    {
      headers: {
        Authorization: `Bearer ${WHATSAPP_TOKEN}`,
        "Content-Type": "application/json",
      },
    }
  );
}

app.get("/", (req, res) => res.send("Webhook Drogaria Pais e Filhos — online ✅"));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Servidor rodando na porta ${PORT}`));
