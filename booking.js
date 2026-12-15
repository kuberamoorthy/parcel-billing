// Live bill calculation. Server recalculates everything identically from active hub charge config.
(function () {
  var form = document.getElementById('bk');
  var GST = parseFloat(form.dataset.gst) || 0;
  var CFG = {};
  try { CFG = JSON.parse(form.dataset.cfg || '{}'); } catch (e) { CFG = {}; }
  if (CFG.gst_pct !== undefined && !isNaN(parseFloat(CFG.gst_pct))) GST = parseFloat(CFG.gst_pct);
  var on = function (k) { return Number(CFG[k]) === 1; };
  var setT = function (id, v) { var el = document.getElementById(id); if (el) el.textContent = f(v); };
  var body = document.querySelector('#items tbody');
  var ddRow = document.getElementById('dd_row');
  var ddInput = document.getElementById('door_delivery_in');
  var ddHint = document.getElementById('dd_hint');
  var odaInput = document.getElementById('oda_in');
  var idx = 0;
  var n = function (v) { v = parseFloat(v); return isNaN(v) || v < 0 ? 0 : v; };
  var r2 = function (x) { return Math.round(x * 100) / 100; };
  var f = function (x) { return (Math.round(x * 100) / 100).toFixed(2); };

  function addRow() {
    var i = idx++;
    var tr = document.createElement('tr');
    tr.innerHTML =
      '<td><select name="items[' + i + '][price_based]"><option>Quantity</option><option>Weight</option></select></td>' +
      '<td><input type="text" name="items[' + i + '][article]" placeholder="Article"></td>' +
      '<td><input type="text" name="items[' + i + '][description]" placeholder="Description"></td>' +
      '<td><input type="number" step="0.01" min="0" name="items[' + i + '][item_value]" placeholder="0.00"></td>' +
      '<td><input type="number" step="0.01" min="0" name="items[' + i + '][weight]" placeholder="0.00"></td>' +
      '<td><input type="number" min="1" value="1" name="items[' + i + '][qty]"></td>' +
      '<td><input type="number" step="0.01" min="0" name="items[' + i + '][unit_price]" placeholder="0.00"></td>' +
      '<td class="r fr">0.00</td>' +
      '<td class="col-rm"><button type="button" class="line small rm" aria-label="Remove item">Remove</button></td>';
    body.appendChild(tr);
  }

  function syncDeliveryMode(freight) {
    var dm = form.querySelector('[name=delivery_mode]:checked');
    var isDoor = dm && dm.value === 'DOOR';
    if (!ddInput || !ddRow) return;
    if (isDoor) {
      ddInput.disabled = false;
      ddInput.placeholder = '0.00';
      ddRow.classList.remove('is-disabled');
      if (ddHint) ddHint.textContent = 'Door Delivery active';
      if (n(CFG.door_delivery_pct) > 0 && !ddInput.dataset.manual) {
        ddInput.value = freight > 0 ? f(r2(freight * n(CFG.door_delivery_pct) / 100)) : '';
      }
    } else {
      ddInput.value = '';
      ddInput.dataset.manual = '';
      ddInput.disabled = true;
      ddInput.placeholder = 'Godown';
      ddRow.classList.add('is-disabled');
      if (ddHint) ddHint.textContent = 'Godown Delivery (₹ 0.00)';
    }
  }

  function calc() {
    var freight = 0, value = 0;
    body.querySelectorAll('tr').forEach(function (tr) {
      var g = function (k) { return tr.querySelector('[name$="[' + k + ']"]').value; };
      var base = g('price_based') === 'Weight' ? n(g('weight')) : Math.max(1, parseInt(g('qty'), 10) || 1);
      var amt = r2(base * n(g('unit_price')));
      tr.querySelector('.fr').textContent = f(amt);
      freight += amt; value += n(g('item_value'));
    });
    syncDeliveryMode(freight);
    if (odaInput && n(CFG.oda_pct) > 0 && !odaInput.dataset.manual) {
      odaInput.value = freight > 0 ? f(r2(freight * n(CFG.oda_pct) / 100)) : '';
    }
    var riskBox = document.getElementById('risk');
    var loading = on('loading_on') ? r2(freight * n(CFG.loading_pct) / 100) : 0;
    var unloading = on('unloading_on') ? r2(freight * n(CFG.unloading_pct) / 100) : 0;
    var handling = on('handling_on') ? r2(freight * n(CFG.handling_pct) / 100) : 0;
    var doc = on('document_on') ? r2(n(CFG.document_amount)) : 0;
    var risk = on('risk_on') && riskBox && riskBox.checked ? r2(value * n(CFG.risk_pct) / 100) : 0;
    var sum = freight + loading + unloading + handling + doc + risk;
    form.querySelectorAll('.chg').forEach(function (e) { if (!e.disabled) sum += n(e.value); });
    sum = r2(sum);
    var gst = r2(sum * GST / 100), net = Math.round(sum + gst);
    var pt = form.querySelector('[name=payment_type]:checked');
    var free = pt && pt.value === 'FREE';
    var z = function (v) { return free ? 0 : v; };
    setT('t_freight', z(freight)); setT('t_loading', z(loading)); setT('t_unloading', z(unloading)); setT('t_handling', z(handling));
    setT('t_document', z(doc)); setT('t_risk', z(risk));
    setT('t_sub', z(sum)); setT('t_gst', z(gst)); setT('t_round', z(net - (sum + gst))); setT('t_net', z(net));
    var items = body.querySelectorAll('tr').length, kg = 0;
    body.querySelectorAll('tr').forEach(function (tr) { kg += n(tr.querySelector('[name$="[weight]"]').value); });
    var lbl = { PAID: 'Paid', TO_PAY: 'To Pay', CREDIT: 'Credit', FREE: 'Free' };
    var dm = form.querySelector('[name=delivery_mode]:checked');
    var dmLbl = dm && dm.value === 'DOOR' ? 'Door Delivery' : 'Godown Delivery';
    document.getElementById('pt_lbl').textContent = (pt ? lbl[pt.value] + ' · ' : '') + dmLbl;
    document.getElementById('b_info').textContent = items + ' item' + (items > 1 ? 's' : '') + ' · ' + f(kg) + ' kg';
  }

  if (ddInput) ddInput.addEventListener('input', function () { ddInput.dataset.manual = ddInput.value === '' ? '' : '1'; });
  if (odaInput) odaInput.addEventListener('input', function () { odaInput.dataset.manual = odaInput.value === '' ? '' : '1'; });
  document.getElementById('add').addEventListener('click', function () { addRow(); calc(); });
  body.addEventListener('click', function (e) {
    if (e.target.classList.contains('rm') && body.children.length > 1) { e.target.closest('tr').remove(); calc(); }
  });
  form.querySelectorAll('.cpick').forEach(function (sel) {
    sel.addEventListener('change', function () {
      var opt = sel.options[sel.selectedIndex];
      if (!opt || !opt.value) return;
      var p = sel.dataset.prefix;
      document.getElementById(p + 'n').value = opt.dataset.name || '';
      document.getElementById(p + 'm').value = opt.dataset.mobile || '';
      document.getElementById(p + 'g').value = opt.dataset.gstin || '';
    });
  });
  form.addEventListener('input', calc);
  form.addEventListener('change', calc);
  addRow(); calc();
})();
