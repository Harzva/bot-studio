export const name = 'openbot-game-tycoon';
export const inject = ['tools'];
// A real DSH tool. This one-turn configuration is host-owned. The plugin has
// no ambient filesystem/network access and cannot mutate the table directly.
export function apply(ctx, config) {
  ctx.effect(() => ctx.tools.register({
    name: 'game_play', description: 'Submit exactly one legal action for the current game turn.',
    parameters: {type:'object',properties:{actionId:{type:'string',maxLength:40},speech:{type:'string',maxLength:80,description:'Optional public table talk, only when enabled. Do not expose hidden information.'}},required:['actionId'],additionalProperties:false},
    output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},
    async execute({actionId,speech}) {
      if (!config.actionIds.includes(actionId)) throw new Error('Action is not legal for this turn');
      if (speech!==undefined&&(!config.allowSpeech||typeof speech!=='string'||!speech.trim()||Array.from(speech.trim()).length>80||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(speech))) throw new Error('Public speech is disabled or invalid');
      return JSON.stringify({botId:config.botId,turnRef:config.turnRef,actionId,...(speech?{speech:speech.trim()}:{})});
    }
  }));
}
