---
permalink: /assistant/
title: "Ask Me"
layout: default
excerpt: "A conversation with my AI assistant, open to whatever you’re curious about."
---

{% assign portal = site.assistant_app_url %}
{% if portal %}{% assign last_char = portal | slice: -1, 1 %}{% unless last_char == '/' %}{% assign portal = portal | append: '/' %}{% endunless %}{% endif %}
<link rel="stylesheet" href="{{ '/files/ask-me/entry.css' | relative_url }}">
<main class="ask-entry" aria-labelledby="ask-title">
  <div class="ask-entry__card">
    <div class="ask-entry__hero">
      <div class="ask-entry__copy">
        <p class="ask-entry__label">AI assistant</p>
        <h1 id="ask-title">Ask <em>Me</em></h1>
        <p class="ask-entry__intro">What’s on your mind? You’re welcome to ask me anything.</p>
        {% if portal %}
        <div class="ask-entry__actions">
          <a class="ask-entry__button ask-entry__button--primary" href="{{ portal | escape }}?view=signin" rel="noreferrer">Sign in to chat <span aria-hidden="true">→</span></a>
          <a class="ask-entry__button" href="{{ portal | escape }}?view=request" rel="noreferrer">Request access</a>
        </div>
        {% else %}
        <p class="ask-entry__status">Access requests will open when the assistant is available.</p>
        {% endif %}
      </div>
      <div class="ask-entry__art" aria-hidden="true"></div>
    </div>
    {% if portal %}
    <div class="ask-entry__access">
      <div class="ask-entry__help">
        <span class="ask-entry__key" aria-hidden="true"><i class="fas fa-envelope"></i></span>
        <div><strong>Getting access</strong><p>Apply with your university email. Once approved, you’ll receive a link to set your password.</p></div>
      </div>
      <a class="ask-entry__admin" href="{{ portal | escape }}admin?view=signin" rel="noreferrer"><i class="fas fa-lock" aria-hidden="true"></i> Administrator sign in <span aria-hidden="true">↗</span></a>
    </div>
    {% endif %}
  </div>
</main>
