import { render } from 'preact';
import { App } from './App.js';
import './styles.css';

const target = document.getElementById('root');
if (target) {
  render(<App />, target);
}
