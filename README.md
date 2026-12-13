# Chaves Gemini da IA compartilhada

O mestre de cada campanha pode cadastrar até cinco chaves Gemini no painel **IA da campanha → Gerenciar chaves**. Todos os participantes autorizados usam o mesmo conjunto; a chave completa não é devolvida ao navegador nem mostrada aos jogadores. O servidor criptografa as chaves com AES-256-GCM antes de guardá-las no Firebase Realtime Database. Se o Gemini responder que uma chave atingiu a cota (`429` ou `RESOURCE_EXHAUSTED`), a função tenta a próxima. Erros de chave inválida não acionam a rotação.

Para validar participantes, a função precisa encontrar campanha e ficha sincronizadas em `sharedData`; ela não confia em nomes enviados pelo navegador. Somente o mestre (`mestreId`) pode listar, cadastrar ou remover as chaves. A conversa compartilhada é separada da IA privada.

Na área **Conversas**, `#GERAL` continua sendo o chat normal e `🤖 IA DA CAMPANHA` é um canal separado: somente as mensagens enviadas nesse canal são encaminhadas ao Gemini. O histórico compartilhado fica salvo em `campaignAi/<campaignId>/messages`; o canal carrega as mensagens mais recentes e permite buscar páginas anteriores. Respostas também atualizam um índice compartilhado de tópicos e resumos em `campaignAi/<campaignId>/topics`, e as mensagens de cada tópico ficam em `campaignAi/<campaignId>/topicMessages`.

Durante a call, as opções **⚡ Ações do Mestre**, **🎲 Dados rápidos** e **🤖 IA da campanha** ficam no menu `⋯`. A primeira opção continua visível e utilizável somente para mestre ou mestre/jogador.

## Preparar e publicar

1. Se ainda não tiver o Firebase CLI, abra o PowerShell e execute `npm install -g firebase-tools`. Depois entre na conta que administra `ymaginity-rpg` com `firebase login`.
2. Gere uma chave de criptografia para o servidor:

   ```powershell
   node -p "require('crypto').randomBytes(32).toString('base64')"
   ```

3. Configure-a como segredo Firebase. O CLI pedirá o valor; cole o resultado do passo anterior. **Esta é a chave de criptografia do servidor, não uma chave Gemini.** Guarde-a com segurança: se for perdida ou trocada sem recriptografar as chaves existentes, elas não poderão mais ser usadas.

   ```powershell
   firebase functions:secrets:set CAMPAIGN_KEYS_ENCRYPTION_KEY --project ymaginity-rpg
   ```

4. Publique a função:

   ```powershell
   firebase deploy --only functions:campaignAi --project ymaginity-rpg
   ```

5. Publique o `index.html` atualizado no site.
6. Abra **IA da campanha → Gerenciar chaves** e, como mestre, cadastre uma ou mais chaves criadas no [Google AI Studio](https://aistudio.google.com/apikey).

Não cole chaves Gemini no chat, no HTML ou em mensagens. Chaves diferentes do mesmo projeto Google podem compartilhar a cota e não necessariamente aumentar os créditos disponíveis.

A publicação de Cloud Functions exige o plano Blaze e pode gerar cobrança. O modelo padrão é `gemini-4-hydrogen`. O backend limita prompts a 4.000 caracteres, 25 solicitações diárias por conta e 100 por campanha.
