OpenBotMarket.init({bridge:window.gameLabBridge,openBot:function(){}});
document.getElementById('open').addEventListener('click',function(){OpenBotMarket.open({opener:document.getElementById('open')});});
OpenBotMarket.open({opener:document.getElementById('open')});
