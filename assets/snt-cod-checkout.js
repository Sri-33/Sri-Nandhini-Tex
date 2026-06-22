/**
 * SNT — COD partial payment: intercepts checkout when COD is selected,
 * POSTs cart to n8n webhook, redirects to draft order invoice URL.
 * Depends on global subscribe / PUB_SUB_EVENTS (pubsub.js, constants.js).
 */
(function () {
  'use strict';

  function cfg() {
    return window.SNT_COD_CONFIG || null;
  }

  function formatMoney(minor, withCode) {
    const c = cfg();
    const cur = (c && c.currency) || 'INR';
    const major = Number(minor) / 100;
    try {
      return new Intl.NumberFormat('en-IN', {
        style: 'currency',
        currency: cur,
        minimumFractionDigits: 0,
        maximumFractionDigits: 2,
      }).format(major);
    } catch (e) {
      return '₹' + major.toFixed(0);
    }
  }

  function shippingMinor() {
    const c = cfg();
    const rupees = c && c.shippingRupees != null ? Number(c.shippingRupees) : 150;
    return Math.round(rupees * 100);
  }

  function debounce(fn, ms) {
    let t;
    return function () {
      clearTimeout(t);
      t = setTimeout(() => fn.apply(this, arguments), ms);
    };
  }

  function updateCartRoots(sareeMinor) {
    const ship = shippingMinor();
    const prepaid = sareeMinor + ship;
    document
      .querySelectorAll('[data-snt-payment-root][data-snt-context="cart"], [data-snt-payment-root][data-snt-context="drawer"]')
      .forEach(function (root) {
        var elP = root.querySelector('[data-snt-prepaid-total]');
        var elC = root.querySelector('[data-snt-cod-collect]');
        var elS = root.querySelector('[data-snt-cod-shipping]');
        if (elP) elP.textContent = formatMoney(prepaid, true);
        if (elC) elC.textContent = formatMoney(sareeMinor, true);
        if (elS) elS.textContent = formatMoney(ship, false);
      });
  }

  function getProductQty() {
    var form = document.querySelector('form[data-type="add-to-cart-form"]');
    if (!form) return 1;
    var q = form.querySelector('input[name="quantity"]');
    var n = parseInt(q && q.value ? q.value : '1', 10);
    return isNaN(n) || n < 1 ? 1 : n;
  }

  function updateProductRoots(unitMinor) {
    var qty = getProductQty();
    var saree = unitMinor * qty;
    var ship = shippingMinor();
    var prepaid = saree + ship;
    document.querySelectorAll('[data-snt-payment-root][data-snt-context="product"]').forEach(function (root) {
      var elP = root.querySelector('[data-snt-prepaid-total]');
      var elC = root.querySelector('[data-snt-cod-collect]');
      var elS = root.querySelector('[data-snt-cod-shipping]');
      if (elP) elP.textContent = formatMoney(prepaid, true);
      if (elC) elC.textContent = formatMoney(saree, true);
      if (elS) elS.textContent = formatMoney(ship, false);
    });
  }

  function fetchCartJson() {
    var url = (window.routes && window.routes.cart_url ? window.routes.cart_url : '/cart') + '.js';
    return fetch(url).then(function (r) {
      return r.json();
    });
  }

  var refreshCartDebounced = debounce(function () {
    fetchCartJson().then(function (cart) {
      updateCartRoots(cart.items_subtotal_price);
    });
  }, 200);

  function applyStoredPreference() {
    var pref = localStorage.getItem('snt_pref_payment_method') || 'prepaid';
    document.querySelectorAll('input[name^="snt_pm_"][value="' + pref + '"]').forEach(function (r) {
      r.checked = true;
    });
    fetch('/cart/update.js', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ attributes: { snt_payment_method: pref } }),
    }).catch(function () {});
  }

  function syncPreferenceFromInput(input) {
    if (!input || !input.name || input.name.indexOf('snt_pm_') !== 0) return;
    var v = input.value;
    localStorage.setItem('snt_pref_payment_method', v);
    fetch('/cart/update.js', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ attributes: { snt_payment_method: v } }),
    }).catch(function () {});
  }

  function getMethodForSubmitter(submitter) {
    if (submitter && submitter.closest && submitter.closest('cart-drawer')) {
      var r = submitter.closest('cart-drawer').querySelector('input[name="snt_pm_drawer"]:checked');
      return (r && r.value) || 'prepaid';
    }
    if (submitter && submitter.closest && submitter.closest('#main-cart-footer')) {
      var r2 = submitter.closest('#main-cart-footer').querySelector('input[name="snt_pm_cart"]:checked');
      return (r2 && r2.value) || 'prepaid';
    }
    return 'prepaid';
  }

  function showCheckoutError(msg) {
    var el = document.getElementById('cart-errors') || document.getElementById('CartDrawer-CartErrors');
    if (el) {
      el.innerHTML = '<div class="form__message" role="alert"><p>' + msg + '</p></div>';
    } else {
      alert(msg);
    }
  }

  async function onCartCheckoutSubmit(e) {
    var form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.id !== 'cart' && form.id !== 'CartDrawer-Form') return;

    var sub = e.submitter;
    if (!sub || sub.getAttribute('name') !== 'checkout') return;

    var c = cfg();
    if (!c || !c.enabled || !c.webhookUrl) return;

    var method = getMethodForSubmitter(sub);
    if (method !== 'cod') return;

    e.preventDefault();
    e.stopPropagation();

    sub.disabled = true;
    sub.setAttribute('aria-busy', 'true');

    try {
      await fetch('/cart/update.js', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          attributes: {
            snt_payment_method: 'cod',
            snt_cod_flow: 'partial_shipping',
          },
        }),
      });

      var cart = await fetchCartJson();
      var shipM = shippingMinor();
      var sareeM = cart.items_subtotal_price;
      var collectM = sareeM;

      var headers = { 'Content-Type': 'application/json' };
      if (c.secret) headers['X-SNT-Secret'] = c.secret;

      var res = await fetch(c.webhookUrl, {
        method: 'POST',
        headers: headers,
        mode: 'cors',
        body: JSON.stringify({
          shop_domain: c.shopDomain,
          payment_method: 'cod_partial',
          cart: cart,
          amounts: {
            currency: c.currency || cart.currency || 'INR',
            merchandise_subtotal_minor: sareeM,
            shipping_prepay_minor: shipM,
            collect_at_delivery_minor: collectM,
          },
        }),
      });

      var data = {};
      try {
        data = await res.json();
      } catch (err) {
        data = {};
      }

      if (!res.ok) {
        throw new Error(data.message || data.error || 'Checkout service error (' + res.status + ')');
      }
      if (data.invoice_url) {
        window.location.href = data.invoice_url;
        return;
      }
      throw new Error(data.message || 'No checkout link returned. Check n8n workflow response.');
    } catch (err) {
      showCheckoutError(err.message || 'Could not start COD checkout.');
      sub.disabled = false;
      sub.removeAttribute('aria-busy');
    }
  }

  document.addEventListener('DOMContentLoaded', function () {
    var c = cfg();
    if (!c || !c.enabled) return;

    applyStoredPreference();

    document.addEventListener('change', function (e) {
      var t = e.target;
      if (t && t.matches && t.matches('input[name^="snt_pm_"]')) {
        syncPreferenceFromInput(t);
      }
      if (t && t.matches && t.matches('form[data-type="add-to-cart-form"] input[name="quantity"]')) {
        if (c.templateProduct && typeof window.SNT_COD_LAST_VARIANT_PRICE === 'number') {
          updateProductRoots(window.SNT_COD_LAST_VARIANT_PRICE);
        }
      }
    });

    document.addEventListener(
      'submit',
      function (e) {
        onCartCheckoutSubmit(e);
      },
      true
    );

    fetchCartJson().then(function (cart) {
      updateCartRoots(cart.items_subtotal_price);
    });

    if (typeof subscribe === 'function' && typeof PUB_SUB_EVENTS !== 'undefined') {
      subscribe(PUB_SUB_EVENTS.cartUpdate, function () {
        refreshCartDebounced();
      });

      subscribe(PUB_SUB_EVENTS.variantChange, function (evt) {
        var v = evt && evt.data && evt.data.variant;
        if (!v || v.price == null) return;
        window.SNT_COD_LAST_VARIANT_PRICE = v.price;
        if (c.templateProduct) updateProductRoots(v.price);
      });
    }

    if (c.templateProduct) {
      var p0 = typeof c.initialVariantPrice === 'number' ? c.initialVariantPrice : null;
      if (p0 != null) {
        window.SNT_COD_LAST_VARIANT_PRICE = p0;
        updateProductRoots(p0);
      }
    }
  });
})();
