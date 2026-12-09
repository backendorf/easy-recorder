# Tarefas: Easy Recorder (v1)

> Fase 3 do SDD. Cada tarefa é pequena, testável e aponta para a spec.

| # | Tarefa | Cobre | Pronto quando |
|---|--------|-------|---------------|
| T01 ✅ | Criar `index.html` com Tailwind, tema escuro e a grade preview + painel | RNF01, RNF06 | Página abre em localhost sem erros no console |
| T02 | `state.js` com o estado e a máquina de estados | seção 7 | Transições inválidas são ignoradas |
| T03 | `media.js`: compartilhar tela, câmera, microfone, listar dispositivos, detectar suporte | RF02–RF04, CA09, CA11 | Cada fonte aparece num `<video>` de teste; cancelar não quebra |
| T04 | `layouts.js` com L1–L4, cantos e tamanhos da bolha | RF01, seção 4 | Retângulos certos para os 4 layouts, com e sem fundo |
| T05 | `compositor.js`: laço de desenho no canvas 1280×720 | RF05, RF10, RNF04 | Preview mostra o layout escolhido ao vivo |
| T06 | `background.js`: cor, imagem, vídeo, tratamento de erro | 4.1, RF05b, CA12–CA14 | Os três tipos de fundo aparecem no preview |
| T07 | Painel de opções: miniaturas de layout, canto/tamanho da bolha, fundo, dispositivos | RF01, RF04, CA02 | Mudar opção atualiza o preview na hora |
| T08 | Mixagem de áudio (mic + aba) e medidor de nível | RF04, RF04b, RF04c, CA07, CA15 | Medidor ou gravação de teste capta os dois |
| T09 | `recorder.js`: contagem 3-2-1, gravar, pausar, retomar, parar, cronômetro | RF06–RF09, CA03–CA05 | Pausa de 5 s não aparece no vídeo |
| T10 | Tela final: player, Baixar com nome padrão, Nova gravação, liberar dispositivos | RF11–RF13, RNF05, CA06, CA10 | Arquivo baixado toca e a luz da câmera apaga |
| T11 | Mensagens de erro: câmera negada, sem suporte, arquivo inválido | CA08, CA11, CA14 | Cada caso mostra aviso em português |
| T12 | Validação manual CA01–CA14 em Chrome e Firefox, registrar em `04-validacao.md` | todos | Todos os CA marcados ou com bug anotado |

| T13 | Highlights por intensidade de voz: anotar níveis, detectar picos, gerar MP4 com progresso | RF19, CA28, CA29 | Botão gera e baixa um MP4 curto com os picos |
| T14 ✅ | Juntar vídeos: bolinhas de ordem e MP4 único | RF24 | Dois vídeos marcados viram um MP4 na ordem |
| T15 ✅ | Estúdio: renomear a tela final e importar vídeos | RF23, RF25 | Vídeo importado aparece com preview e entra na junção |
| T16 ✅ | Transcrição automática (Whisper no navegador, `transcribe.js`) | RF26 | Texto aparece com as palavras clicáveis |
| T17 ✅ | Cortar vícios de linguagem marcados | RF27 | MP4 "Sem vícios" não tem os trechos marcados |
| T19 ✅ | Hesitações: esticadas, arrastadas, lacunas com voz; teste em `tests/transcribe.test.mjs` | RF28 | `node tests/transcribe.test.mjs` passa |
| T20 ✅ | Lista de vícios editável e salva | RF29 | Mudar a lista muda as sugestões |
| T21 ✅ | Estúdio em etapas (indicador, Voltar/Avançar, painéis por etapa) | RF30 | Cada etapa mostra só o seu painel |
| T22 ✅ | Título e descrição com Gemini (`gemini.js`) | RF31 | Com chave e transcrição, gera título e descrição editáveis |
| T23 ✅ | Transcrição pelo Gemini em blocos de 2 min (remove o Whisper) | RF26 | `node tests/transcribe.test.mjs` passa; transcrição volta com palavras e tempos |
| T24 ✅ | Botão Estúdio na tela inicial (abrir sem gravar) | RF32 | Abre na etapa 1 com Importar em destaque |
| T25 ✅ | Corte exato com ffmpeg.wasm (`cutter.js`), com reserva em tempo real | RF33 | Vídeo "Sem vícios" sem resto de vício nas emendas |
| T26 ✅ | Onda com regiões arrastáveis (`wave.js`) sincronizada com o texto | RF34 | Arrastar borda muda o corte; arrastar na onda cria [corte] |
| T27 ✅ | Acelerar transcrição: áudio pelo ffmpeg, resposta compacta, Flash-Lite padrão | RF26 | `parseWords` testado; leitura do áudio não leva a duração do vídeo |
| T28 ✅ | Alinhar palavras aos trechos de fala (`alignWords`, `sanitizeTimes`), blocos de 15 s (depois 40 s, com Flash como padrão, para o texto sair mais preciso) | RF35 | Teste sintético: erro de ±0,4 s volta a ≤ 40 ms |
| T29 ✅ | Tela de abertura Gravar/Estúdio | RF36 | Câmera só é pedida ao escolher Gravar |
| T30 ✅ | Barra do Gemini no topo do Estúdio | RF37 | Chave e modelo visíveis em todas as etapas |
| T31 ✅ | "Trocar sozinho" alterna a ordem de tela e câmera a cada saída (`swap` em `layouts.js`) | RF21, CA32b | `node tests/layouts.test.mjs` passa |
| T18 | Remoção de silêncios | 9.1 | Adiada |

Ordem sugerida: T01 → T02 → T03 → T04 → T05 → T07 → T06 → T08 → T09 → T10 → T11 → T12.
