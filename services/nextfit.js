async function verificarPagamento(codigoCadastro, enviadoEm) {
  if (!authState.token) throw new Error('Faça login na Next Fit primeiro.');

  const payloadListar = {
    CodigoCadastro: Number(codigoCadastro),
    Limit: 20,
    Page: 1,
    Sort: [{ Property: 'DataVencimento', Direction: 'DESC' }]
  };

  const res = await fetch(`${NEXTFIT_API_BASE}/CadastroFatura/Listar`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${authState.token}`
    },
    body: JSON.stringify(payloadListar)
  });

  if (!res.ok) throw new Error(`HTTP ${res.status} ao consultar faturas do cadastro ${codigoCadastro}`);
  const data = await res.json();
  const faturas = data.Content || [];

  const dtDisparo = new Date(enviadoEm).getTime();

  // Procura fatura com Status 2 (Pago) cujo DataPagamento seja posterior ao disparo
  const faturaRecuperada = faturas.find(f =>
    f.Status === 2 && f.DataPagamento && new Date(f.DataPagamento).getTime() > dtDisparo
  );

  if (faturaRecuperada) {
    return {
      pago: true,
      recuperado: true,
      dataPagamento: faturaRecuperada.DataPagamento,
      valorRecuperado: Number(faturaRecuperada.ValorTotal || faturaRecuperada.Valor || 0)
    };
  }

  // Se não há mais nenhuma fatura em aberto (Status 1) e existe fatura paga anterior, marca como pago para não rechecar
  const temAberta = faturas.some(f => f.Status === 1);
  if (!temAberta && faturas.some(f => f.Status === 2)) {
    const ultimaPaga = faturas.find(f => f.Status === 2);
    return {
      pago: true,
      recuperado: false,
      dataPagamento: ultimaPaga?.DataPagamento || null,
      valorRecuperado: 0
    };
  }

  return { pago: false, recuperado: false };
}