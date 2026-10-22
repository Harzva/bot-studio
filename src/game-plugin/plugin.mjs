export const name = 'openbot-game-space';
export const inject = ['tools'];
// A real DSH tool. This one-turn configuration is host-owned. The plugin has
// no ambient filesystem/network access and cannot mutate the table directly.
export function apply(ctx, config) {
  ctx.effect(() => ctx.tools.register({
    name: 'game_play', description: 'Submit exactly one legal action for the current game turn.',
    parameters: {type:'object',properties:{actionId:{type:'string',maxLength:40}},required:['actionId'],additionalProperties:false},
    output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},
    async execute({actionId}) {
      if (!config.actionIds.includes(actionId)) throw new Error('Action is not legal for this turn');
      return JSON.stringify({botId:config.botId,turnRef:config.turnRef,actionId});
    }
  }));
}
