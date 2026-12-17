import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
const cors={
 "Access-Control-Allow-Origin":"*",
 "Access-Control-Allow-Headers":"authorization, x-client-info, apikey, content-type",
 "Access-Control-Allow-Methods":"POST, OPTIONS",
 "Cache-Control":"no-store"
};
Deno.serve(async(req:Request)=>{
 const reply=(data:unknown,status=200)=>new Response(JSON.stringify(data),{status,headers:{...cors,"Content-Type":"application/json; charset=utf-8"}});
 if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
 if(req.method!=="POST")return reply({error:"Método não permitido"},405);
 const header=req.headers.get("Authorization")||"";
 if(!header.startsWith("Bearer "))return reply({error:"Faça login na conta exclusiva."},401);
 const url=Deno.env.get("SUPABASE_URL"),key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
 if(!url||!key)return reply({error:"Serviço indisponível."},503);
 const admin=createClient(url,key,{auth:{persistSession:false}});
 const {data:auth,error:authError}=await admin.auth.getUser(header.slice(7));
 if(authError||!auth.user)return reply({error:"Sessão inválida."},401);
 if(auth.user.id!=="36f28c0d-aeac-46e8-b891-3dd85314e449")return reply({error:"Somente o proprietário pode acessar."},403);
 const {data:allowed,error:roleError}=await admin.rpc("is_icec_admin",{p_user_id:auth.user.id});
 if(roleError||allowed!==true)return reply({error:"Permissão insuficiente."},403);
 let body:{action?:string;confirmation?:string;ballot_id?:number;candidate_id?:number;category_id?:number|null;name?:string;names?:string[];candidate_ids?:number[];photo_base64?:string};
 try{body=await req.json()}catch{return reply({error:"Pedido inválido"},400)}
 if(body?.action==="photo_upload" || body?.action==="photo_remove"){
   const cid=Number(body.candidate_id);
   if(!Number.isSafeInteger(cid) || cid<1) return reply({error:"Candidato inválido."},400);
   const {data:checked,error:checkError}=await admin.rpc("icec_owner_photo_change",{p_user_id:auth.user.id,p_candidate_id:cid,p_action:"check",p_new_path:null});
   if(checkError || checked?.ok!==true) return reply({error:checkError?.message||"Alteração de foto indisponível."},409);
   const candidate={photo_path:checked.old_path};
   const bucket=admin.storage.from("icec-candidate-photos");
   if(body.action==="photo_remove"){
     const {error:updateError}=await admin.rpc("icec_owner_photo_change",{p_user_id:auth.user.id,p_candidate_id:cid,p_action:"remove",p_new_path:null});
     if(updateError) return reply({error:updateError.message||"Não foi possível desvincular a foto."},409);
     if(candidate.photo_path)await bucket.remove([candidate.photo_path]);
     return reply({ok:true,photo_url:null});
   }
   const base64=body.photo_base64;
   if(typeof base64!=="string" || base64.length<100 || base64.length>550000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64))return reply({error:"Foto JPEG inválida ou muito grande. Limite de 400 KB."},400);
   let bytes:Uint8Array;try{bytes=Uint8Array.from(atob(base64),ch=>ch.charCodeAt(0));}catch{return reply({error:"Foto inválida."},400);}
   if(bytes.length>400000 || bytes.length<100 || bytes[0]!==255 || bytes[1]!==216 || bytes[2]!==255) return reply({error:"Envie uma foto JPEG válida de até 400 KB."},400);
   const path=cid+"/"+crypto.randomUUID()+".jpg";
   const {error:uploadError}=await bucket.upload(path,bytes,{contentType:"image/jpeg",cacheControl:"300",upsert:false});
   if(uploadError)return reply({error:"Não foi possível salvar a imagem: "+uploadError.message},409);
   const {error:updateError}=await admin.rpc("icec_owner_photo_change",{p_user_id:auth.user.id,p_candidate_id:cid,p_action:"save",p_new_path:path});
   if(updateError){await bucket.remove([path]);return reply({error:"Não foi possível associar a foto ao candidato."},409);}
   if(candidate.photo_path)await bucket.remove([candidate.photo_path]);
   return reply({ok:true,photo_url:bucket.getPublicUrl(path).data.publicUrl});
 }
 if(body?.action==="ballot_gate_status" || body?.action==="ballot_gate_enable" || body?.action==="ballot_gate_advance"){
   const operation=body.action==="ballot_gate_status"?"status":body.action==="ballot_gate_enable"?"enable":"advance";
   const {data,error}=await admin.rpc("icec_owner_ballot_gate",{
     p_user_id:auth.user.id,p_action:operation,
     p_confirmation:typeof body.confirmation==="string"?body.confirmation:null
   });
   if(error)return reply({error:"Controle de cédulas: "+String(error.message||"falha no servidor").slice(0,400)},409);
   return reply(data);
 }
 if(body?.action==="status"){
   const {data,error}=await admin.rpc("icec_owner_rehearsal_status",{p_user_id:auth.user.id});
   if(error)return reply({error:"Falha na consulta do estado."},409);
   return reply(data);
 }
 if(body?.action==="reset"){
   if(body.confirmation!=="REINICIAR ENSAIO OFICIAL ICEC")return reply({error:"Confirmação incorreta."},400);
   const {data,error}=await admin.rpc("icec_owner_rehearsal_reset",{p_user_id:auth.user.id,p_confirmation:body.confirmation});
   if(error)return reply({error:"Falha no reinício: "+String(error.message||"erro interno").slice(0,450)},409);
   return reply(data);
 }
 if(body?.action==="stage2_preview" || body?.action==="stage2_approve" || body?.action==="stage2_start"){
   const operation=body.action==="stage2_preview"?"preview":body.action==="stage2_approve"?"approve":"start";
   const ids=Array.isArray(body.candidate_ids)&&body.candidate_ids.every(v=>Number.isSafeInteger(v))?body.candidate_ids:null;
   const {data,error}=await admin.rpc("icec_owner_stage2",{
      p_user_id:auth.user.id,p_action:operation,p_candidate_ids:ids,p_confirmation:body.confirmation||null
   });
   if(error)return reply({error:"Operação não realizada: "+String(error.message||"erro interno").slice(0,400)},409);
   return reply(data);
 }
 if(body?.action==="candidate_catalog" || body?.action==="candidate_rename" ||
    body?.action==="candidate_add" || body?.action==="candidate_remove" ||
    body?.action==="candidate_replace"){
   const actionMap:Record<string,string>={
     candidate_catalog:"catalog",candidate_rename:"rename",candidate_add:"add",
     candidate_remove:"remove",candidate_replace:"replace"
   };
   const operation=actionMap[body.action];
   if(operation!=="catalog"){
     if(!Number.isInteger(body.ballot_id)||body.ballot_id!<1||body.ballot_id!>6)
       return reply({error:"Cédula inválida."},400);
   }
   const args={
     p_user_id:auth.user.id,
     p_action:operation,
     p_ballot_id:operation==="catalog"?null:body.ballot_id,
     p_candidate_id:Number.isSafeInteger(body.candidate_id)?body.candidate_id:null,
     p_category_id:Number.isInteger(body.category_id)?body.category_id:null,
     p_name:typeof body.name==="string"?body.name:null,
     p_names:Array.isArray(body.names)?body.names:null,
     p_confirmation:typeof body.confirmation==="string"?body.confirmation:null
   };
   const {data,error}=await admin.rpc("icec_owner_manage_candidates",args);
   if(error)return reply({error:"Não foi possível gerenciar candidatos: "+String(error.message||"erro interno").slice(0,400)},409);
   return reply(data);
 }
 return reply({error:"Ação não autorizada."},400);
});