import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

  if (req.method !== "POST") return reply({ error: "Método não permitido." }, 405);
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey) return reply({ error: "Serviço indisponível." }, 500);

  let body: { action?: string; code?: string; ballot_id?: number; candidate_ids?: number[] };
  try { body = await req.json(); } catch { return reply({ error: "Pedido inválido." }, 400); }

  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

  if (!body || typeof body !== 'object' || Array.isArray(body)) return reply({error:'Pedido inválido.'},400);
  if (body.action === "status") {
    const {data,error}=await admin.rpc("icec_member_election_status");
    if(error || !["closed","open","finished"].includes(data)) return reply({error:"Situação indisponível."},503);
    const [{data:phase},{data:gate, error:gateError}]=await Promise.all([
      admin.rpc("icec_member_phase"),admin.rpc("icec_member_ballot_gate")
    ]);
    if(gateError)return reply({error:"Não foi possível confirmar a cédula liberada."},503);
    return reply({election_status:data,phase:phase||"stage1",test_only:false,
      sequential_enabled:gate?.enabled===true,active_ballot_id:gate?.active_ballot_id??null});
  }
  if (body.action === "catalog") {
    const [{ data: ballots, error: ballotError }, { data: electionStatus, error: statusError }] =
      await Promise.all([
        admin.rpc("icec_member_ballot_catalog"),
        admin.rpc("icec_member_election_status"),
      ]);
    if (ballotError || statusError) return reply({ error: "Não foi possível carregar a votação." }, 500);
    const [{data:phase},{data:gate, error:gateError}]=await Promise.all([
      admin.rpc("icec_member_phase"),admin.rpc("icec_member_ballot_gate")
    ]);
    if(gateError)return reply({error:"Não foi possível confirmar a cédula liberada."},503);
    return reply({ ballots: ballots ?? [], election_status: electionStatus ?? "closed",phase:phase||"stage1",
      sequential_enabled:gate?.enabled===true,active_ballot_id:gate?.active_ballot_id??null });
  }

  if (body.action !== "check_code" && body.action !== "submit_vote") {
    return reply({ error: "Ação não reconhecida." }, 400);
  }
  const {data:state,error:stateError}=await admin.rpc("icec_member_election_status");
  if(stateError || state!=="open") return reply({error:"A votação não está aberta."},409);
  if (typeof body.code !== "string" || !(/^[0-9]{7}$/.test(body.code.trim()) || (body.code.trim().length >= 12 && body.code.trim().length <= 64))) {
    return reply({ error: "Informe um código válido." }, 400);
  }

  const clientIp = req.headers.get("cf-connecting-ip")?.trim();
  if (!clientIp) return reply({ error: "Não foi possível validar a origem da conexão. Tente novamente." }, 503);

  const material = new TextEncoder().encode(clientIp + ":" + serviceKey);
  const digest = await crypto.subtle.digest("SHA-256", material);
  const ipHash = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");

  const { data: allowed, error: limitError } = await admin.rpc("icec_member_rate_limit", { p_ip_hash: ipHash });
  if (limitError) return reply({ error: "Não foi possível validar a tentativa. Tente novamente." }, 503);
  if (allowed !== true) return reply({ error: "Muitas tentativas nesta conexão. Aguarde cinco minutos e tente novamente." }, 429);

  if (body.action === "check_code") {
    const { data, error } = await admin.rpc("icec_member_check_code", { p_code: body.code });
    if (error) return reply({ error: "Não foi possível conferir o código." }, 500);
    return reply(data ?? { valid: false, submitted_ballot_ids: [] });
  }

  if (!Number.isInteger(body.ballot_id) || !Array.isArray(body.candidate_ids) ||
      (body.candidate_ids.length === 0 && ![1, 3, 5, 6].includes(body.ballot_id)) || body.candidate_ids.length > 40 ||
      !body.candidate_ids.every((v) => Number.isSafeInteger(v))) {
    return reply({ error: "Confira as opções selecionadas." }, 400);
  }

  const { data, error } = await admin.rpc("cast_icec_vote", {
    p_code: body.code, p_ballot_id: body.ballot_id, p_candidate_ids: body.candidate_ids,
  });
  if (error) return reply({ error: "Não foi possível registrar o voto. Confira o código e as escolhas." }, 400);
  return reply({ accepted: data?.accepted === true });
});